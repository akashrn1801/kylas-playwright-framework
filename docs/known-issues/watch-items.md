# Known Issues — Watch Items (open, moved out of the active list)

> **Purpose:** Open or unverified items whose evidence is a one-time observation or a never-run CI/Jenkins path, moved from `docs/KNOWN_ISSUES_ACTIVE.md` to keep that file under its budget. IDs are unchanged; each is still tracked and listed in the pointer lines of the active file (some entries were shortened to conclusion + next check on 2026-12-07).
> **Read when:** you touch the code, workflow or Jenkinsfile an entry names, or a CI/report failure looks like one of them.
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ 6f13e59

Closing one: move a ≤15-line summary to its resolved topic file and delete it here and from the pointer line in the active file. Unlike the other files in this folder, these are NOT resolved.

### KI-34 — Field-config reset job and concurrency groups: never run, GitHub behaviours unconfirmed
- **Status:** unverified (implemented 2026-10-06; only static checks done) · **Since:** 2026-10-06
- **What:** [ADR 0009](../adr/0009-field-config-reset-and-account-lock.md). 11 unconfirmed items (full list: [sharding-and-locks.md](./sharding-and-locks.md)): the tool ran against a real app only as one local dry-run (2026-10-23); timeouts are guesses; GitHub behaviour of `continue-on-error`, approval-waiting runs, `always()` after cancel and a displaced pending `stage` push is unobserved.
- **Next check:** dry-run `npm run reset:field-config -- --env qa|staging|prod --dry-run` while no CI run is active on that account; the first real CI run of each workflow after merge.

### KI-36 — Sandbox formFields split never exercised in a real CI run
- **Status:** unverified (implemented 2026-10-07) · **Since:** 2026-10-07
- **What:** checked offline only (real `decide` script on synthetic file lists, actionlint, `--list`). Unobserved on GitHub: skipped-`run-tests` matrix behaviour; the 180-min scoped timeout. Full list: [sharding-and-locks.md](./sharding-and-locks.md). **Next:** the first sandbox push touching only formFields files: 6 matrix jobs run, `playwright-selective` skipped.

### KI-38 — Sandbox formFields entity selection: never exercised on GitHub
- **Status:** unverified (implemented 2026-10-08) · **Since:** 2026-10-08
- **What:** sandbox runs only the formFields entities `detect-tests.sh` selects; offline only. The dependency rule is direct-import only (a transitively reached file selects nothing). Full list: [sharding-and-locks.md](./sharding-and-locks.md). Revert: 2026-10-08 amendment in [ADR 0002](../adr/0002-formfields-carve-out-from-sharding.md). **Next:** the first sandbox push touching one entity's files: one `playwright-formFields (<entity>)` job and a complete-run email.

### KI-37 — Install-step bound and incomplete-run handling: unproven by a real run's logs
- **Status:** partly confirmed (implemented 2026-10-08; mirror rewrite and a healthy install read in real CI 2026-10-28) · **Since:** 2026-10-07
- **What:** [ADR 0010](../adr/0010-incomplete-run-handling-and-bounded-install.md). Confirmed (sandbox run 40454948545, shard 1): the apt mirror rewrite and a first-attempt install in 28 s (limit 300 s). Still stub-tested only: the retry, the leftover-`apt-get` kill and the 570 s budget (apt-stall cause, run 37669596623, unknown); `syncHistory` via pure functions. Full list: [sharding-and-locks.md](./sharding-and-locks.md). **Next check:** the first real install failure or retry (`Playwright browser install failed` annotation).
- **Update 2026-12-03 (stage run 47152347281, all 5 shards, original and rerun):** the install failed at 300 s + 245 s: the `http://archive.ubuntu.com` InRelease and `noble-updates/main` fetches returned `Ign` while the image's own `https://archive.ubuntu.com/ubuntu/` entry gave Hit/Get; QA installed in 118 s on http. Hardened, `Ign` cause unconfirmed: the mirror rewrite now targets `https://`. Not yet run in CI: check the first stage/qa log for `apt mirror: rewriting ... to https://archive.ubuntu.com/ubuntu/`.

### KI-12 — Sequenced formFields-after-core is not yet proven by a real run
- **Status:** unverified · **Since:** 2026-10-06 (commit `1bd03cc`)
- **What:** `needs: run-tests` + `if: ${{ !cancelled() }}` on `run-formfields-tests`, the conditional product-fixture creation (`src/auth/productFixtureNeed.ts`) and the load-signal table are checked by actionlint and synthetic runs only. `main.yml`'s four non-`plan` jobs carry `environment: production`; required reviewers would add an approval prompt. Wall-clock roughly doubles by design ([ADR 0007](../adr/0007-sequence-formfields-after-core.md)). **Next:** first real run: the three job-graph cases, the "Load Signals by Job" table, `main` approval. Re-run gate: [ADR 0015](../adr/0015-skip-passed-formfields-on-rerun-and-rerun-shard.md).

### KI-13 — `globalSetup` product-reference-data HTTP 400 on staging
- **Status:** unverified · **Since:** 2026-09-04
- **What:** `GET /products/layout?view=create` once returned `HTTP 400` before any test started on staging (QA unaffected; reproduced 2/2 that day). `withTransientRetry()` retries only 429/5xx, so a 400 fails fast. Most likely staging backend contention (2026-07-28); never root-caused. **Next:** needs backend/infra access; replicate `globalSetup.ts`'s two-logins-then-API sequence under load. History: [rate-limits-and-error-pages.md](./rate-limits-and-error-pages.md).

### KI-14 — Jenkins changes not confirmed by a real execution
- **Status:** unverified · **Since:** 2026-09-04 / 2026-09-09
- **What:** the base `Jenkinsfile`'s per-stage timeouts, branch-to-test-selection fix and `github-credentials` binding for `history:sync`/`estimate-duration` were verified structurally only (sharding: [KI-47](#ki-47--sharded-jenkins-two-core-lanes-at-once-still-unproven)). **Next:** the first real run per branch: selection, stage timeouts, a new `runSource: "jenkins"` record in `history/<env>.jsonl`. History: [ci-pipelines.md](./ci-pipelines.md).

### KI-45 — Host suspend stretches Jenkins timeouts (main #13 sat 3,773 min on a 24 h limit)
- **Status:** fix applied 2026-10-28 (sleep masked by the maintainer; not re-checked by Claude) · **Since:** 2026-10-20
- **What:** #13 parked at the approval gate; its 24 h timeout fired 2.6 days later; the journal shows 38.8 h of suspend in that window. Likely (unverified): JVM timers stop in suspend. Fix: sleep disabled ([RUNBOOK](../RUNBOOK.md#jenkins-sharded-runs-setup-and-operation) step 1); the approval step logs the real wall-clock age. **Next:** check those stamps on the next real approval. History: [ci-pipelines.md](./ci-pipelines.md).

### KI-46 — GitHub cannot see Jenkins runs
- **Status:** open (procedural only) · **Since:** 2026-10-28
- **What:** the Jenkins locks and guard keep a Jenkins run from overlapping Jenkins or GitHub runs, but the `kylas-*` concurrency groups only see GitHub runs ([ADR 0009](../adr/0009-field-config-reset-and-account-lock.md)). Dispatching `main.yml`/`prod.yml` (or pushing `qa`/`stage`/`sandbox`) while Jenkins holds the account is not prevented; the guard has a check-then-run window. **Next:** check Jenkins for a running build on that environment first ([RUNBOOK](../RUNBOOK.md#jenkins-sharded-runs-setup-and-operation)); a real fix needs a workflow-side check (maintainer decision).

### KI-47 — Sharded Jenkins: two core lanes at once still unproven
- **Status:** partly confirmed (live 2026-10-28) · **Since:** 2026-10-28
- **What:** [ADR 0012](../adr/0012-jenkins-sharded-runs-locks-and-guard.md). An unsharded sandbox build and a sharded QA build both passed (locks, guard Clear, "All 7 shards reported", merge, history, PARTIAL email). Unproven: 2 core lanes at once, script approvals, `finally` reset after an abort, speed/memory estimates, the guard's PAT. **Next:** a full sharded QA run with the default 2 core lanes ([RUNBOOK](../RUNBOOK.md#jenkins-sharded-runs-setup-and-operation) step 6).

### KI-15 — Real GitHub Jobs API response shape for the "CI Job Stats" card
- **Status:** unverified · **Since:** 2026-09-29
- **What:** `src/notifications/JobStats.ts` assumes `started_at` / `completed_at` / `name` per job from GitHub's documented schema; never seen against a real run's response. The email section also depends on the formFields job-name template.
- **Next check:** first real sharded run — section renders, total is sane, only the notify job is `incomplete`.

### KI-18 — Unmeasured reporting pipeline gaps
- **Status:** open · **Since:** 2026-09-30 / 2026-10-06
- **What:** (a) `syncHistory.ts`, `notify.ts`, `src/reporters/MiscErrorReporter.ts` still use `console.*` instead of `logger` (11 / 1 / 28 call sites); (b) misc errors captured by `ErrorCollector` inside `globalSetup` go to a pid-named worker file that `MiscErrorReporter.onBegin()` deletes; (c) the `/fields` list `ERR_ABORTED` noise is allowlisted; any other `ERR_ABORTED` family needs zero-correlation evidence first. History: [reporting-and-notifications.md](./reporting-and-notifications.md).

---

## C. Code-quality debts (verified in the repo on the date above)

### KI-19 — The escalated sandbox run's formFields track ignores `--grep @regression`
- **Status:** open · **Since:** 2026-10-06
- **What:** Build #186 reported 916 tests, not the 898 `@regression` count: core shards apply `--grep @regression`, each formFields shard runs both spec files with no grep (417 vs 399 tagged). Also: a manual re-run of failed jobs re-runs `merge-and-report` (7 attempts, 7 emails); "Verify all shards reported" counts zips, so a stale blob passes. Arithmetic: [sharding-and-locks.md](./sharding-and-locks.md). **Next:** decide whether formFields should honor the tag filter.

## Accepted behavior / decisions needed (moved from the active list, 2026-11-18)

- **KI-30 — `deriveModuleFromFile()` display names** (`Call-logs`, `ProductsAndServices`, `login.spec.ts` counted under Dashboard) are deliberately unfixed: renaming would break trend continuity in `ci/reporting-history`. Read the code comment above the final name computation before touching it.
- **KI-31 — Lead `fillEditForm()` does not update Timezone/Country/Professional fields** (Contact's updates Timezone and Professional only). Create-only was the lower-risk choice; extending it is a maintainer decision.
- **KI-32 — Company Website validation has no negative test** (the custom `UrlField` does).
- **KI-33 — Quotation report entity type is deployed to QA only** (as of 2026-09-09; **UNVERIFIED**: `ReportsPage.ts` comments disagree on stage/prod and nothing in the repo settles it); the two tests that need it self-skip via a live presence check — re-verify per environment ([ci-pipelines.md](./ci-pipelines.md), [reports-module.md](./reports-module.md)).

### KI-01 — FFPS5: stable across re-testing, root cause unconfirmed
- **Status:** inconclusive (currently stable; original symptom never reproduced) · **Since:** 2026-09-23 (re-investigated 2026-09-28)
- **What:** `FFPS5 admin should confirm typing exactly the minimum allowed characters in the Text field is accepted when creating a product` (`tests/ui/formFields/productsAndServicesFieldLimits.spec.ts`). Six independent conditions reproduced neither symptom ([form-fields.md](../known-issues/form-fields.md)). **Next:** on a recurrence capture the failing run's `trace.zip` at that moment; do not re-argue from theory. Bounded retries stay as labeled hardening (rule 10).

### KI-02 — FFRPS8 is a load-dependent flake with no prior record
- **Status:** inconclusive · **Since:** 2026-10-06 CI results (reported by the repo owner)
- **What:** `FFRPS8 restricted user should confirm typing too few characters in the Text field is rejected when creating a product` (`tests/rbac/formFields/productsAndServicesFieldLimits.rbac.spec.ts`) fails intermittently under concurrent CI load. **Next:** per rule 21 a clean isolated run proves nothing; look for the same symptom on siblings sharing the P&S form-field lock (`productsAndServicesFormFieldLock.ts`; [sharding-and-locks.md](../known-issues/sharding-and-locks.md)). Maybe related to KI-01.

### KI-06 — Part of the first sharded qa run's elevated flaky count is not root-caused
- **Status:** unverified · **Since:** 2026-09-09
- **What:** 14 flaky tests in that run vs a historical 1–3; 8 are explained by the `wrongPage`-landing and ellipsis-toggle fixes ([ci-pipelines.md](../known-issues/ci-pipelines.md)), the other 6 were never individually traced (no trace-level access then).
- **Next check:** compare the flaky count of the next full sharded qa runs against that baseline before opening an investigation — only a recurring test justifies one.

### KI-07 — `browser.newContext()` CDP Protocol error: one occurrence, cause unconfirmed
- **Status:** inconclusive · **Since:** 2026-08-26
- **What:** a thrown Protocol error during fixture setup in one long multi-worker run (resource-pressure-consistent, never reproduced). The adjacent structural gap (recovery login not wrapped, so setup got one attempt instead of two) was fixed ([locators-and-timing.md](../known-issues/locators-and-timing.md)); the Protocol error itself was deliberately not hardened (rule 10).
- **Next check:** a recurrence with resource metrics (`free -h`, process counts) from the runner.

## Moved from KNOWN_ISSUES_ACTIVE.md on 2026-11-25 (verbatim, to keep that file inside 30k)

### KI-17 — Cross-worker re-login collision: hypothesis, never confirmed
- **Status:** inconclusive · **Since:** 2026-08-07
- **What:** two occurrences (a Lead create-POST wait; a Quotations HTTP 500 after three rapid re-auth cycles) correlated with another worker forcing a fresh login for the same role. `AuthManager` serializes file writes (`withFileLock` + atomic rename), so file corruption is excluded; a same-role session-invalidation collision is not.
- **Next check:** per-worker credential isolation or a confirmed trace; until then treat a lone `--workers>1` ID-capture timeout near a `forcing a fresh login` log line as suspect.

### KI-43 — Staging search index not reflecting new records (sandbox 38582148420: 64 failed, 38690038228: 55 failed)
- **Status:** open (staging environment problem, live probe 2026-10-15; no test-code fix possible; run 40279659288 passed: recovery, not proof) · **Since:** 2026-10-14
- **What:** just-created deals/contacts/leads/companies never appeared in search lookups (empty react-select, `retryFind*` false, meeting 422 `01503001`, call-log 403); a created deal stayed absent from `GET /v1/search/deal/lookup` for 188 s. Possible recurrence 2026-10-29.
- **Ask / next check:** is the staging indexer backlogged (HYPOTHESIS)? Ask the Kylas team before closing. Detail: [rbac-and-test-isolation.md](./rbac-and-test-isolation.md) ("OPEN (KI-43)").

## Moved from KNOWN_ISSUES_ACTIVE.md on 2026-11-26 (verbatim, to keep that file inside 30k)

### KI-53 / KI-54 / KI-55 — Lead coverage watch items (2026-10-30): old shares (hygiene), session-expired runs, meeting-ID capture; detail in [rbac-and-test-isolation.md](./rbac-and-test-isolation.md)

### KI-50 — QA front end drops custom-field values typed in the first ~0.5 s of the product form
- **Status:** test-side fix `9e60850`, unverified by a full QA run; app-side drop to be reported to Kylas · **Since:** 2026-10-28
- **What:** on QA's new front end a custom-field value typed within about 0.5 s of the P&S form opening is posted at the top level (HTTP 200) and dropped; `waitForFormFieldDefinitions()` now waits for the definitions. Detail: [products-and-services.md](./products-and-services.md). **Next:** the promotion `qa.yml` run: no FLAT saves or "definitions not seen" warnings.

### KI-11 — The formFields shard matrix does not scale with test growth
- **Status:** open · **Since:** 2026-09-29
- **What:** `run-formfields-tests` is a fixed one-job-per-entity matrix (deliberate, [ADR 0002](../adr/0002-formfields-carve-out-from-sharding.md)); the slowest entity (Lead) measured about 110 min against a 180-minute `timeout-minutes`. **Next:** re-measure before merging any large formFields addition; if near the ceiling, split that entity's UI and RBAC files into two sequenced jobs (never split a pair across *concurrent* machines).

### KI-16 — JWT lifetime is not a stable constant; `ensureFreshSession()` margin is unsized
- **Status:** open · **Since:** 2026-08-10 (re-opened 2026-08-11)
- **What:** measured token lifetimes differ (~10.4 h, ~20 min once, ~101 min later). Since ADR 0016 the refresh margin is sized from the token's own `expiresIn`, because the app signs the user out ~10 min before expiry when `GET /v1/tokens/refresh/` answers 400. Why the lifetime varies is unexplained. History: [session-expiry-and-auth.md](./session-expiry-and-auth.md).

### KI-21 — Unbounded random-option clicks remain in Leads and Quotations
- **Status:** unverified (carried over; not re-read this session) · **Since:** 2026-07
- **What:** `LeadsPage.ts` close-reason radio and convert-to-deal product selection, and several `QuotationsPage.ts` random-option pickers use a raw unbounded `.click()`. `QuotationsPage.fillOwner()` was fixed. Pattern to apply: `BasePage.selectRandomOptionWithRetry()` ([PATTERNS.md](../PATTERNS.md)).

### KI-23 — `assertQuotationInList()` can false-positive on the never-cleaned QA dataset
- **Status:** open (verified: delegates to `retryFindInList()` and checks the search term appears in a row) · **Since:** 2026-08-17
- **What:** `/v1/quotations/search` is fuzzy OR-word matching capped at 10 results and the target need not be among them. Affects every test using this assertion.

### KI-24 — Four private `selectDateInPicker()` copies; the month-jump control is unused
- **Status:** open (verified: `QuotationsPage`, `CallLogsPage`, `DealsPage`, `ReportsPage`) · **Since:** 2026-08-10
- **What:** native date pickers are independently maintained, unlike the shared custom-field version; a `.custom-month-year-dropdown` direct-jump control (~41% faster for distant months) is not used in the repo.

### KI-25 — Stale "always runs `--workers=1`" comments in Reports specs
- **Status:** open, doc-only (verified at `tests/ui/reports/reports.spec.ts` ~L127/L152 and `tests/rbac/reports.rbac.spec.ts` ~L114) · **Since:** 2026-09-09
- **What:** the comments justify plain `test.describe()` (not `.serial`) by single-worker, declaration-order execution; sharding makes both false. The blocks are still safe because the assertion is `toBeGreaterThanOrEqual`. Correct the comment when either file is next edited.

### KI-26 — Repo hygiene
- **Status:** open · **What:** no committed `.env.example` (gitignored); legacy `.eslintrc.json` never read by `npm run lint`; prettier drift in `LeadsPage.ts` and `BasePage.ts` (`QuotationsPage.ts` is clean as of 2026-10-27); inert `agent_delegation` / `investigation_log` block in `.claude/settings.json`. Detail: [ci-pipelines.md](./ci-pipelines.md). <!-- ref-ok -->

### KI-35 — React-select menu left open blocks the next click (QA only): fixed locally, not yet seen in CI
- **Status:** open for CI confirmation · **Since:** 2026-10-07
- **What:** `BasePage.ensureReactSelectMenuClosed()` ([ADR 0011](../adr/0011-react-select-menu-closed-contract.md)) is used by BasePage helpers and 9 modules (not `LeadsPage.ts`); passed locally on QA 2026-10-08 ([locators-and-timing.md](./locators-and-timing.md)). Not verified: why QA differs from stage. **Part 2 (open):** `saveEditedProduct()` has no `blur()` + `networkidle` before Save; see [products-and-services.md](./products-and-services.md).

### KI-44 — `CompaniesPage.captureCompanyIdFromResponse()` matches a bare `includes('companies')` (rule 15)
- **Status:** latent, NOT reproduced · **Since:** 2026-07-16 (recorded 2026-10-27)
- **What:** no `/v1/companies/` requirement (`src/modules/companies/CompaniesPage.ts:424-445`; the other modules have it). Deliberate at the time: the clone POST path was unconfirmed. Only caller `cloneCompany()`; a null id fails loudly, a wrong id is the risk.
- **Next check:** confirm the clone POST path from a trace, then reuse the regex; re-run clone 3-5x. Analysis: [locators-and-timing.md](./locators-and-timing.md) ("KI-44 detail").

### KI-71 — Staging-wide API stalls: 2026-11-18 once, 2026-11-19 three windows in one run (sandbox 44361216176)
- **Status:** open, environment (staging backend), 4 windows in 2 days · **Since:** 2026-11-18
- **What:** windows where every `/v1/` call of a shard (or of all 5 shards) was held 44-60 s and released together (11-18 18:37:04-09; 11-19 05:26, 05:32-05:33, 05:40-05:41; a later 13:42-13:43Z, then 429 pages: KI-72). Proven by trace or log ("request sent, no answer"): login.spec:16 attempt 1, meetings.rbac:189 (`contacts/lookup`), tasks.rbac:39 (`users/lookup`, `tasks/search`), contacts.rbac:81, contacts.rbac:572 (`POST /v1/contacts/` 44,683 ms), `POST /v1/deals/` 500 `01003002` after 46 s. deals.rbac:323: hold proven, but the app dropped its requests at 60 s (the test now reloads once on a transport failure). call-logs.rbac:472 attempt 1: probable, unproven. Not holds (ours, fixed or instrumented 2026-11-19): deals.rbac:666, call-logs.rbac:247, :472 retry, call-logs.spec:554.
- **Tests:** no wait passes a stall; failures say "sent, no answer" or "never sent"; list/detail failures append `describePageStall()`.
- **Next check:** compare timestamps across shards on a recurrence; ask Kylas for gateway logs for the windows above.

### Notes redesign (QA 2026-12-07): shared notes helpers, callers and ripple check
- **Status:** fixed in code, uncommitted (group A); QA 2026-12-07: the 13 target tests and deals.rbac:558, 14 of 14 passed; NT1-NT9 27/27 · **Since:** 2026-12-07
- **App change (deliberate):** a parent's Notes card (company, contact, lead, deal) is a tab group (`div[role="group"][aria-label="Filter notes by entity"]`, `button.notes-chip`, `aria-pressed`): the entity's own notes, then Meetings, Tasks, Call logs (none for a company); tabs are `disabled` until loaded; items `article.note-item`, skeleton `.note-skeleton__item`, delete `.note-item__delete` + `.note-item__confirm`. A child's (task, meeting, call log) notes are a collapsed accordion (`.notes-accordion__toggle`, `.notes-accordion__refresh`). `.note.card`, `.react-loading-skeleton` rows and `.view-notes-cta` / `.view-call-notes-cta` are gone.
- **Ripple check (rule 9), 2026-12-08 — one notes API:** specs read and write notes only through `NotesPage` (`addOwnNote`, `ownNoteCount`, `expectOwnNoteCount`, `deleteFirstOwnNote`, `expectNoteText`, `expectNoteTextAbsent`; the text is read from the Notes card's own `.note-text-container iframe`, absent-checks need every listed note rendered, so an unloaded list cannot pass). `BasePage.notesPanel(ownTab)` / `addNoteInOpenPanel` stay as its engine (callers: `NotesPage`, `LeadsPage.addNote/getNoteCount`, which also reports the record). Removed: `BasePage.assertNoteTextPresent` (page-wide iframe scan), `Companies/Contacts/DealsPage.addNoteFromPanel`, five inline spec blocks (CO9, COR17, CR17, D25, L28). `TasksPage.assertNoteAdded` now uses `NotesPage.expandAccordion/refreshAccordion/expectNoteText` (task panel checked live: card-scoped frame count 1). Call logs keep their own panel code (CL13 passes live, DOM unchanged; allowlisted). Guard: `check:conventions` rule `notes-dom-only-in-notes-page` (a literal naming the notes DOM outside `NotesPage`/`BasePage`, `notesPanel()` or an iframe scan in a spec, `data-toggle="dropdown"` / `button#confirm.btn-danger` in a spec); mutation-proved with a temp spec (6 of 6 caught).
- **Lead bulk bar (QA 2026-12-08, admin and restricted):** Email, Update, Whatsapp, **Run Campaign**, Export, Delete. `LeadsPage.assertBulkActions` is exact (L66, L72); the old presence check could not see the new item.
- **App team, low priority:** `GET /v1/notes/relation` answers 400 (no `targetEntityOwnerId`) when the Notes icon is opened before the entity's data arrived (contact reproduced, lead once); the list stays empty and does not retry. Not worked around in the tests. 2026-12-07 second lead occurrence (QA `leads.rbac:473`, restricted user on a lead shared with Note, 1 of 4 runs; 3/3 on re-run): the lead header, Owner and pipeline were rendered and the click's `notes/relation` still went out without `targetEntityOwnerId` (400, panel "No notes found"); the same run logged `api-429=10`. A standalone probe with the framework's header gate: 3/3 with the owner id. Cause not confirmed (load-dependent, labelled so); the header-name gate in `LeadsPage.clickRightPanelIcon` is not proven to be the app's readiness signal.
- **Notes panel, QA vs staging (probes 2026-12-07):** child tabs fire a search on select: Meetings `POST /v1/meetings/notes/related/search?page=1&…`, Call logs `POST /v1/call-logs/notes/related/search?page=1&…` (both 200 on staging, 2026-12-08), Tasks `POST /v1/notes/tasks/related/search?page=0&…` (404, KI-85, shows "No notes found"; the call-logs one answered 404 on QA 2026-12-07). Tabs are `disabled` until loaded (seen on staging).

### Reports create form (QA 2026-12-07): the entity comes from the tab it is opened from

Verified live on all nine tabs (Lead, Deal, Contact, Company, Task, Meeting, Call log, Email, Quotation): "Create New Report" opens `/sales/reports/create` with Entity Type preset to the tab's entity; from the default list or by URL it shows Lead; the control stays changeable. The option click once hit "element was detached" (unexplained); restricted user not confirmed.
- Validation carousel (QA + staging 2026-12-07, 25 ms probes): "next" changes the counter first; ~130 ms later the app moves focus from the button to the field the message names and, for Dimensions, opens its invalid-state menu with a fixed full-viewport overlay (`css-1dsbpcp`) that swallows the next click (`reports.spec:556` failed 2/2 QA, 2/3 even with an instant menu check). `assertValidationCarouselContains` now awaits the button losing focus (`waitForCarouselFocusHandOff`) then `ensureNoOpenMenu()` (Escape). Callers: `reports.spec:581/588`, `reports.rbac:409`.
- Fix: `ReportsPage.goToCreateReport(tab)` opens that tab's list and asserts the preselection (`assertEntityTypePreselected`); `fillReportForm` re-selects only when another entity shows. `ReportListTab` = creatable types + Email. Callers checked (reports, reports.rbac, dashboard UI and RBAC); the mid-form switch test keeps `selectEntityType('Deal')` on purpose. New: `reportEntityTabs.spec.ts` RP5 (one per tab) and RP6; they leave without saving.

## Moved from KNOWN_ISSUES_ACTIVE.md on 2026-12-08 (verbatim, to keep that file inside 30k)

### KI-86 — Later improvement, needs full regression: globalSetup/login finds the app signed out after login and says "localStorage has no userId" (QA, 2026-12-07)
- **Status:** open, **not changed** (`src/auth` and `announcementPopup.ts` are core: ripple check + full regression first) · **Since:** 2026-12-07
- **Evidence:** admin attempt 1 (trace `test-results/qa/global-setup-traces/admin-attempt1-1796663070065.zip`): login returned the old session's token with `expiresIn` 463 s; the app fired 4 parallel `GET /v1/tokens/refresh/` with one refresh token: 1 × 200, 3 × `400 001002`; then `tenants/usage` 401 and the page ended on `/signIn`; `users/me` was never requested. Not a late `userId`: the app's refresh window ([ADR 0027](../adr/0027-adr-0017-amendments-evidence.md), the 654 s case). Attempt 2 passed (the loop retried).
- **Proposed:** in `ensureIntroSeen` (`src/utils/announcementPopup.ts`) throw at once when `page.url()` is `/signIn` or `userId` is missing: "signed out by the app right after login (refresh window, token expiresIn <n> s)" instead of waiting 8 s and a misleading message; optional `userId` wait for the slow-`users/me` case (KS11b). Callers: `globalSetup.ts:753`, `authManager.ts:356`, `:751`; `stateGuard.ts:65` unchanged. Failure path only.
- **Also possible:** check the saved token's remaining life before the login of a `SESSION_RENEW=1` run.

### KI-79 — Sandbox selective targets assumed one shard (run 45942780971, 2026-11-27)
- **Status:** open (fix applied, one real sandbox run still to confirm) · **Since:** 2026-11-27
- **What:** a 16-spec (~450 tests) selective target ran as ONE shard (`--shard=1/1`) and hit the 3 h limit. Now a target above `SELECTIVE_ESCALATION_THRESHOLD` (150, `.github/scripts/escalate-selective-target.sh`) escalates to `--grep @regression` with every formFields entity; `check:selective-escalation` covers it.
- **Next check:** the first real sandbox run with a >150-test selection (log line "selective target of N tests exceeds 150: escalated ..."). The escalated run is `@regression` only, so it can be fewer tests than selected.

### KI-93 — Shard count above 8 (about 1000 core tests): the sandbox login stagger wraps, the other workflows have none
- **Status:** stagger fixed 2026-12-09 (ADR 0030: non-wrapping, 20 s x (id-1), max 180 s, all four workflows; not yet seen in a run); the concurrency cap is per worker only · **Since:** 2026-12-08
- **What:** above 8 shards the sandbox login stagger wraps (`sandbox.yml:567`, `SHARD_ID % 8`: shards 9-12 start with shards 1-4, shard 8 at 0 s) and `qa.yml`, `stage.yml` and `main.yml` have no stagger at all; ADR 0017 records `000004` "Database error" at 10 simultaneous logins (run 42034935606; also seen at 4). Everything else follows the planner's count (matrix, completeness check, rerun pattern, merge; Jenkins runs `CORE_LANES` 1-4 at once).
- **Next check:** before core tests approach 1000 (`npm run check:shard-plan` prints the count), add a non-wrapping stagger (min(id-1, cap) x 20 s) to all four workflows and consider a concurrency cap (a `max-parallel` was evaluated and not added, [sharding-and-locks.md](./sharding-and-locks.md)).
