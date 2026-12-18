# Known Issues — Watch Items (open, moved out of the active list)

> **Purpose:** Open or unverified items whose evidence is a one-time observation or a never-run CI/Jenkins path, moved from `docs/KNOWN_ISSUES_ACTIVE.md` to keep that file under its budget. IDs are unchanged; each is still tracked and listed in the pointer lines of the active file (some entries were shortened to conclusion + next check on 2026-12-07).
> **Read when:** you touch the code, workflow or Jenkinsfile an entry names, or a CI/report failure looks like one of them.
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-18 @ 82f6c83

Older entries (KI-34 to KI-07, 2026-10 and 2026-11): [watch-items-2026-11.md](./watch-items-2026-11.md).

Closing one: move a ≤15-line summary to its resolved topic file and delete it here and from the pointer line in the active file. Unlike the other files in this folder, these are NOT resolved.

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

Verified live on all nine tabs (Lead, Deal, Contact, Company, Call log, Meeting, Task, Quotation, Email; the app reordered the tabs 2026-12-18, staging): "Create New Report" opens `/sales/reports/create` with Entity Type preset to the tab's entity; from the default list or by URL it shows Lead. UPDATE 2026-12-16 (staging, admin and restricted): the control is now LOCKED (below). The option click once hit "element was detached" (unexplained); restricted user not confirmed.
- Validation carousel (QA + staging 2026-12-07, 25 ms probes): "next" changes the counter first; ~130 ms later the app moves focus from the button to the field the message names and, for Dimensions, opens its invalid-state menu with a fixed full-viewport overlay (`css-1dsbpcp`) that swallows the next click (`reports.spec:556` failed 2/2 QA, 2/3 even with an instant menu check). `assertValidationCarouselContains` now awaits the button losing focus (`waitForCarouselFocusHandOff`) then `ensureNoOpenMenu()` (Escape). Callers: `reports.spec:581/588`, `reports.rbac:409`.
- Fix: `ReportsPage.goToCreateReport(tab)` opens that tab's list and asserts the preselection (`assertEntityTypePreselected`); `fillReportForm` now throws when the form is not on the data's entity (see the 2026-12-16 lock note). `ReportListTab` = creatable types + Email. Callers checked (reports, reports.rbac, dashboard UI and RBAC); `selectEntityType` is removed (the mid-form test no longer switches the entity). New: `reportEntityTabs.spec.ts` RP5 (one per tab) and RP6; they leave without saving.
- **Entity lock (staging 2026-12-16, qa has it, prod does not yet):** opened from an entity tab, the create form shows that entity and locks it. Reports: Entity Type input `disabled=true`, control class `is-invalid__control--is-disabled`, click opens no menu (Chart Type beside it: enabled, menu opens); a plain Playwright click on it times out (pointer events ignored). Same on staging for the restricted user. Seen locked (screenshots) on Manage Pipelines, Canned Messages and Email Templates (greyed select); fixed entity (no choice) on Workflows, Picklist Dependencies and Custom Fields; Field Rules, Scoring Rules and Layouts show no entity field. Only Reports code selected an entity in a create form. Tests: RP6 asserts the lock (`assertEntityTypeLocked`); `skipIfQuotationEntityTypeUnavailable` checks the Quotation tab (the menu click failed 5/5 on QA, run 49532185739); the mid-form test dropped only its entity switch.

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
- **Status:** stagger fixed 2026-12-09 (ADR 0030: non-wrapping, 20 s x (id-1), max 180 s, all four workflows; seen in sandbox #275: 0 login 429 on all 5 core shards; `qa.yml` and `main.yml` got it at f454be1, not yet run); the concurrency cap is per worker only · **Since:** 2026-12-08
- **What:** above 8 shards the sandbox login stagger wraps (`sandbox.yml:567`, `SHARD_ID % 8`: shards 9-12 start with shards 1-4, shard 8 at 0 s) and `qa.yml`, `stage.yml` and `main.yml` have no stagger at all; ADR 0017 records `000004` "Database error" at 10 simultaneous logins (run 42034935606; also seen at 4). Everything else follows the planner's count (matrix, completeness check, rerun pattern, merge; Jenkins runs `CORE_LANES` 1-4 at once).
- **Next check:** before core tests approach 1000 (`npm run check:shard-plan` prints the count), add a non-wrapping stagger (min(id-1, cap) x 20 s) to all four workflows and consider a concurrency cap (a `max-parallel` was evaluated and not added, [sharding-and-locks.md](./sharding-and-locks.md)).
- **Shard balance (sandbox #275, 5 shards):** 1h03m-1h51m (43% spread), run 2h54m. Follow-up: regenerate the planner weights from this green run (`npm run generate:file-durations`). 4 tests were 1.4-2.1 min slower than in #274/#273 (probably load; not investigated).

## Moved from KNOWN_ISSUES_ACTIVE.md on 2026-12-09 (verbatim, to keep that file inside 30k)

### KI-68 — App shell stuck on "Loading" after a direct-URL navigation (2026-11-16)
- **Status:** open, intermittent, backend/network side proven by the network log · **Since:** staging `leads.rbac.spec.ts:744` x24 (2 of 24)
- **What:** after `goto /sales/leads/details/<id>` the page stayed on the splash: `GET /v1/entities/label` and `/v1/tenants` were never answered (HAR -1), so no lead GET followed; `waitForLeadDetailsPage()` failed by name.

### KI-67 — Clone lead form: Last Name sometimes loses the " Copy" pre-fill (2026-11-16)
- **Status:** open, tracked; tests do not fail on it (owner 2026-11-17: not an app bug) · **Since:** sandbox 38855451748 (2026-10-16); staging 2/24, 3/24 at 4 workers
- **What:** store-hook probe: passing opens (38/38) go FORM_SUCCESS(44) -> INITIALIZE(42) 3-21 ms later -> `CHANGE lastName "X Copy"`; the failing open (1 of 39) CHANGEs first (no field registered), then INITIALIZE(42) wipes it.
- **Test:** `cloneLead(original)` must pass (form open, original first name, save gives a NEW id); a missing " Copy" only adds a `known-issue` annotation + warning.

### KI-64 — `assertNoFormErrors` 1.5 s grace sleep and per-module sleeps remain (2026-11-05)
- **Status:** open, deliberate leftover (ADR 0016, B3; sleeps go to B6) · **Since:** 2026-11-04 plan RC4
- **What:** `BasePage.assertNoFormErrors(context, confirmedSave?)` skips the 1.5 s pause only when the caller passes its confirmed save response (Tasks edit, due-date; Contacts edit; Meetings create; Call Logs edit). Others keep the pause. Other `waitForTimeout` left: ADR 0014 backoffs (`BasePage` ~1041, `authManager` ~167).
- **Next check:** migrate the other callers to pass their `saveAndAwait` response; never raise the 1.5 s.

### KI-63 — `BasePage.click()` legs stack to ~150 s worst case (2026-11-05)
- **Status:** open, deliberate leftover (ADR 0016, B2) · **Since:** 2026-11-04 plan RC1
- **What:** render wait (60 s) + click (15 s) + recovery render wait (60 s) + click (15 s) can exceed the 120 s CI test budget; the test then fails as "Test timeout" without the named step. Not merged into one deadline because that would cut a slow-but-healthy recovery.
- **Mitigation:** the sign-out racer starts recovery within seconds, so the second leg normally has its full budget; CI `actionTimeout` is now 60 s (was 90 s).
- **Next check:** after the sandbox 10-worker run, grep for "Test timeout of 120000ms" whose last step is a `click`.

### KI-89 (open) — `scripts/` is not type-checked: `npx tsc --noEmit` covers only `src`, `tests`, `config` (2026-12-08)
- **Status:** open, deliberate (owner: tsconfig unchanged for now) · **Since:** 2026-12-08
- **What:** `tsconfig.json` `include` is `src/**/*`, `tests/**/*`, `config/**/*`; a type error in `scripts/*.ts` shows only when `ts-node` runs that script (a duplicate `const` in `check-build235.ts` did). **Method used:** a tsconfig outside the repo that extends it with absolute `include` of the three plus `scripts/**/*`, `noEmit`, `rootDir` = the repo, `typeRoots` = the repo's `node_modules/@types`; `npx tsc -p <it>` gave 0 errors on 2026-12-08.
- **Proposed:** add `scripts/**/*` to `include` (or a `tsconfig.scripts.json` and a `typecheck` npm script for CI and pre-push). **Risk:** scripts with type errors start failing the Definition-of-Done `tsc` and pre-push; Playwright ignores `include`, so tests are unaffected. Run the outside config first and list the errors.

### KI-88 (open) — `qa.yml`, `stage.yml`, `main.yml` hard-code 6 formFields and 1 shortcuts shard in the completeness check (2026-12-08)
- **Status:** open, left as is (owner decision) · **Since:** 2026-12-08
- **What:** `verify-shard-completeness.sh <env> <shard_total> 6 1` (`qa.yml:680`, `stage.yml:701`, `main.yml:659`). Right for today's matrices (6 entities, one shortcuts job); drop an entity or skip the shortcuts job and the run reads incomplete, and the Module Analytics "not in this run" rows (they need a complete file) disappear. `sandbox.yml:1420` derives both numbers from its plan.
- **Proposed:** derive both from the matrices as `sandbox.yml` does (a workflow change, for review). `dev.yml`, `prod.yml` and `Jenkinsfile.qa/.prod/.sandbox/.staging` write no completeness file: no muted rows there, correct for tag subsets.

### KI-87 (open) — `detect-tests.sh` keeps its own singular→plural list (2026-12-08)
- **Status:** open, not changed (a `.github` file for the owner's direct review) · **Since:** 2026-12-08
- **What:** `.github/scripts/detect-tests.sh:162-170`: a `case` maps a factory name (`company`, `contact`, `lead`, `deal`, `meeting`, `task`, `quotation`) to its test folder, a hand list like the one `ReportParser` had (now folder matching, [ADR 0028](../adr/0028-module-analytics-rows-per-side-and-modules-from-disk.md)).
- **Proposed:** match `$raw`, `${raw}s`, `${raw%y}ies` against the folders under `tests/ui` and `tests/rbac` (case-insensitive, exact candidate, no prefix match); keep the `productsandservices` branch and the `*)` fallback. **Risk:** it decides which tests CI runs, so a wrong match silently runs too few or too many: needs a shell test with synthetic file lists first.
