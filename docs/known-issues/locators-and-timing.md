# Locators, Waits and Timing — Resolved History

> **Purpose:** Resolved code bugs in page objects and shared `BasePage` helpers: navigation readiness, dropdown picks, locators, ID capture, CI-found timing fixes.
> **Read when:** writing or debugging a wait/locator/dropdown interaction, or a failure looks like "click did nothing", "element not found", "timeout".
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-28 @ 099ce7a

Open items: [../KNOWN_ISSUES_ACTIVE.md](../KNOWN_ISSUES_ACTIVE.md) and [watch-items.md](./watch-items.md) (KI-21, KI-23, KI-24 moved there 2026-11-26). Reusable rules: [../PATTERNS.md](../PATTERNS.md). Session/429 recovery: [session-expiry-and-auth.md](./session-expiry-and-auth.md), [rate-limits-and-error-pages.md](./rate-limits-and-error-pages.md).

### Sandbox #272 and #273 flaky batches (KI-100, KI-101) — closed 2026-12-15, moved verbatim 2026-12-18

### KI-100 — Sandbox #272 flaky tests (7), classified 2026-12-10; all fixed, staging proof 2026-12-10 passed (items 1-12); verified clean in sandbox #275 (all seven passed, none flaky)
- contacts:244 / FFRC16 (Add form opened empty after 429s) -> `openFormWithRecovery`; NT3 (slow notes searches vs a fixed 15 s) -> `waitForListLoaded`; call-logs:756 (re-rendered shut menu) -> `reopen`; tasks:433 (one-shot count); R65 `reports:1000` (report minute window vs API seconds) -> `floorToReportMinute` + stable reads; leads.rbac:1519 (KI-98); L68 cached board view -> `recoverFromCachedBoardView`. #273: FFRC16's form ladder, the API, 429-page and Add-form ladders all ran on real 429s and recovered; board recovery not triggered (no collision).

### KI-101 — Sandbox #273 (b59b763): deals.rbac 1107, 212, 565, 593 and shortcuts KS11a (classified 2026-12-10, fixes in the round 4/5 commits; 1107, 212, 565, 593 and KS11a verified clean in sandbox #275, 2026-12-15)
- **1107 (d + b):** timed out at 480 s on both attempts: no hang, a uniform slowdown on a busy shard; the one-time task relation targets (118/113 s) sat inside the test budget (a fresh worker pays them again) -> fixture `relationTargetsReady` with its own timeout; a 15 s missed entity-GET response -> `responseSinceNavigation`. Same hidden cost in any spec using DealsPage.createDeal without named records, TasksPage.fillRelation, MeetingsPage.fillRelatedTo, addContactToDeal: deals.rbac declares `relationTargetRoles`, the others still build lazily (a warning names it).
- **212 (b + d):** the app signed the user out after `GET /v1/contacts/has-duplicates` 400 001002 (08:43:15.207; why unexplained, KI-81/92 family); the wait began on /signIn and the helper page had no recovery -> both fixed. **565 (b):** `notes/relation` and `tenants/usage` hung 15-27 s -> in-flight extension. **593 (b):** `GET /v1/companies/lookup` 400 000000 "Connection prematurely closed BEFORE response" after 11.55 s -> ADR 0014 amendment.
- **KS11a (class b + d, fixed in the round 5 commits, verified clean in sandbox #275):** `shortcuts.spec.ts:737` hit a 429 window (10:52:39.9-40.1: `entities/label`, `users/me/settings`, `users/me/permissions`, no Retry-After) and the app showed Forbidden and never sent `users/me`; `openWithoutDismissal` waited 120 s for it (the test budget) with no Forbidden/429 detection. Now `expectIntroOpen` waits 20 s (up to 45 s only while a `/v1/` call is in flight) on the module's start-up recovery (ForbiddenHome + a start-up 429: reload, 2/6/15/22/28 s, 75 s budget) and fails by name; other failures (a 401 on users/me) are thrown at once. Proof K1-K6.

### Navigation drift across 6 modules — 2026-07-27
- **Symptom:** Generic element-not-found timeouts long after a list/detail page "loaded".
- **Root cause:** Every `waitForXDetailsPage()`/`waitForListReady()` (e.g. `TasksPage.waitForListReady()`) resolved on the first URL match with no guarantee it stayed, and the entity-GET wait had a silent `.catch(() => null)`; the client router could bounce away under load. Also `DealsPage.getAssociatedContactId()`/`getAssociatedContactName()` had no timeout (this repo sets no `actionTimeout`, default 0), and a zombie session-expiry listener outlived `Promise.race`.
- **Fix:** shared `BasePage.waitForEntityDetailPage()`/`waitForEntityListPage()` (list: Leads, Contacts, Companies, Deals, P&S; detail: those plus Tasks and Quotations; `TasksPage`, `CallLogsPage` and `QuotationsPage` still have their own private `waitForListReady()`); an explicit 10s bound on the Deals getters at the time (since replaced: both now read `getAssociatedContacts()` -> `fetchCurrentDealApiData()`, an in-page `fetch` of `GET /deals/<id>` that logs a warning and returns null on failure, with no 10s bound); listener-free `page.waitForResponse()` in the race.
- **Revert:** restore the per-module copies (not advised).
- **Commit:** `f395b14`.

### Random-option-pick dropdown hangs — 2026-07
- **Symptom:** Unbounded 480s hangs picking a random react-select option (Deals product row/associated contact, Tasks, Call Logs, Meetings).
- **Root cause:** Unbounded `textContent()` + `.click()`; retrying the same index can be futile (one index persistently non-actionable).
- **Fix:** `BasePage.selectRandomOptionWithRetry(options, description, opts?)` — 3 attempts, 15000ms each, re-rolling a fresh index. `DealsPage.fillDealForm()` associated contact/company is random by design (2026-07-05 CI-hang fix); pass `associatedContactName`/`associatedCompanyName` when ownership matters.
- **Revert:** revert the helper and call sites.
- **Commit:** `0b8c735`.

### `BasePage.fillSearchAndWaitForOptions()` retry allowlist — 2026-07
- **Symptom:** Transient network errors during option search failed tests.
- **Root cause:** No retry on transient failures.
- **Fix:** `TRANSIENT_NETWORK_ERROR_PATTERNS` is deliberately narrow (DNS, reset, refused, timeout, unreachable); excludes real HTTP 4xx/5xx and routine `ERR_ABORTED`. Do not widen without live evidence.
- **Revert:** n/a.
- **Commit:** unknown — see `git log -S'TRANSIENT_NETWORK_ERROR_PATTERNS'`.

### ID-capture predicates matched unrelated background requests — 2026-07
- **Symptom:** False "save failed silently" despite a success toast; ID captured as `null`.
- **Root cause:** `captureXxxIdFromResponse()` used `.includes('/deals')`/`'companies'`, matching an analytics POST (`/v4/reports/deals`) in 3 places.
- **Fix:** require the versioned `/v1/<module>/` path and exclude `/reports/` (Deals, Leads, Contacts, Tasks, Meetings). Deliberate leftover: `CompaniesPage.captureCompanyIdFromResponse()` still matches a bare `includes('companies')` and only excludes `/reports/` (its code comment says it is the same shape of bug, not observed failing there; contrary to standing rule 15), and the sibling `captureCompanyCreateOutcome()` already uses a `/v1/companies/` regex. Recorded as latent in [KI-44](../KNOWN_ISSUES_ACTIVE.md). Two further `armResponseWaitWithRecovery` races fixed: a synchronous `hasFired()` signal, and a bounded retry for the app's own redirect aborting recovery navigation (`net::ERR_ABORTED`).
- **Revert:** n/a — keep.
- **Commit:** `a1d8291`.

### Lead multi-select "chip drop" — 2026-07
- **Symptom:** `selectRandomFromMultiValueReactSelect()` silently dropped an earlier chip.
- **Root cause:** The reopen click hit the control div's centre, which drifts onto a prior chip's remove icon as chips wrap.
- **Fix:** target the control's own `<input>` child.
- **Revert:** revert that locator.
- **Commit:** unknown — see `git log -S'selectRandomFromMultiValueReactSelect'`.

### Company Phones field collision — 2026-07
- **Symptom:** A Lead phone locator also matched Company Phones' first entry.
- **Root cause:** Loose `input[id*="input_phone_0"]` substring match.
- **Fix:** exact `name="phoneNumbers[0]"` in Leads/Contacts/Companies. Also: GPS "Get GPS Address" trigger is section-scoped (`BasePage.getFormSectionContainer()`/`getGpsAddressTrigger()` return section-scoped locators; `fillAddressViaGpsOrManual()` throws when more than one trigger matches); `escapeRegExp()` consolidated into `BasePage`.
- **Revert:** revert the locators.
- **Commit:** `c9a4537` (`escapeRegExp`).

### Per-row DOM-read loops in `QuotationsPage.ts` — 2026-07
- **Symptom:** List verification 6–38x slower than needed.
- **Root cause:** Three methods called `.innerText()` per row in a loop.
- **Fix:** one batched `allTextContents()`. Apply the same wherever the loop shape recurs.
- **Revert:** n/a.
- **Commit:** unknown — see `git log -S'allTextContents' -- src/modules/quotations`.

### `CallLogsPage` Associated Deal "zero options" — 2026-08
- **Symptom:** Intermittent empty option list.
- **Root cause:** Data linkage, not index lag: `ensureOwnedDealExists()` created the deal without `associatedContactName`, linking a random contact. "Index lag" has been the wrong first guess twice — disprove it first.
- **Fix:** thread the contact name through.
- **Revert:** revert the call-site argument.
- **Commit:** unknown — see `git log -S'ensureOwnedDealExists'`.

### Sandbox batch: CL21/CL23/TC23/TC21/TK24/CL22/CL24 — 2026-08-03
- **Symptom:** Seven CI-only failures.
- **Root cause:** CL21/CL23 menu left open intercepting pointer events; TC23 three stacked `waitForTimeout(200)` in `BasePage.selectDateTimeCustomField()` blew the 480s budget; CL22 unscoped "Log a call" locator; CL24 too-narrow validation-error locator; TC21 tab click without `withSessionExpiryRecovery()`; TK24 unbounded `expect(timeInput).toBeEnabled()`.
- **Fix:** `openDropdownById()` + `force: true`; one condition wait for `.rc-time-picker-panel` to hide; `.first()` scope; add `.alert-danger:visible`; wrap in recovery; 5s non-blocking check with warning.
- **Revert:** revert per-method.
- **Commit:** unknown — see `git log --grep=CL21`.

### Sandbox batch: CL39/CL32/CL33/D28/Quotations detail — 2026-08-09
- **Symptom:** Five failures in a `--workers=2` run.
- **Root cause:** CL39 two `generateCallLogData()` calls without pinned `entityType` could yield a nonexistent `callType` and the option click had no timeout; D28 `DealsPage.cloneDeal()` never verified it saw the Clone modal (`#editEntityModal` is shared); `QuotationsPage.waitForListReady()` never checked readiness and `openCreateForm()`'s click was unbounded; CL32/CL33 are the app-side JS race in `openCallLogForm` — `CallLogsPage.openLogACallForm()` exhausts its 5 attempts when the app throws `Cannot read properties of undefined (reading 'content')` under concurrent sessions (real Kylas bug, tracked outside this repo); CL18 general load.
- **Fix:** pin `entityType`, bound option clicks; check `.modal-title`, widen the Name pre-fill wait 10s→20s (`DealsPage.cloneDeal()`; `TasksPage.cloneTaskViaEllipsis()` still waits 10s for its modal title and Name field); race list container vs create button, route click through bounded `this.click()`, bound `fillOwner()` (3 attempts); log the real caught error and URL on every `CallLogsPage.openLogACallForm()` retry; reload-and-retry on `CallLogsPage.clickEditButton()`.
- **Revert:** revert per-method.
- **Commit:** unknown — see `git log --grep=CL39`.

### Call recording `ERR_BLOCKED_BY_ORB` retracted — 2026-08-11
- **Symptom:** Recording playback blocked.
- **Root cause:** Test fixture `test-recording.mp3` was a 40-byte ID3-only stub, not a Kylas defect.
- **Fix:** regenerated with real audio.
- **Revert:** n/a.
- **Commit:** unknown — see `git log -- src/data/files/test-recording.mp3`.

### Deals clone saved a stale name — 2026-08-23
- **Symptom:** `DealsPage.cloneDeal()` pre-save readiness wait timed out under load; a first non-fatal fix saved a clone with its pre-"Copy" name.
- **Root cause:** Save clicked while async pre-fill still committed; a modal snapshot is not an end state.
- **Fix:** bounded 2-attempt modal-open-and-settle retry; verify via captured new ID ≠ original ID and the name on the clone's own detail page (`assertClonedDealName()`, called from `deals.spec.ts`; `cloneDeal()` itself now also fails without a captured POST ID and re-opens the clone by ID to check the submitted name). Rule: verify a mutation by its stable end state.
- **Revert:** revert `cloneDeal()`/`assertClonedDealName()`.
- **Commit:** `c9a4537`.

### Products chip clearing and product-search truncation — 2026-08-23
- **Symptom:** `clearAllProducts()` threw "chips still present after the clear loop reported done"; product search for fixtures returned 50 alphabetical rows without the target.
- **Root cause:** Async hydration of the Requirement section; `BasePage.searchAndSelectByName()` searched the first word only and every fixture starts with `[QA-Auto]`.
- **Fix:** bounded 4-round settle loop (stability window) and search with the full name; no `waitForTimeout(150)` remains in `src/`. Current code: `LeadsPage.clearAllProducts()` wraps `BasePage.clearAllChipsFromMultiSelect()` (the loop; its error reads "N chip(s) still present after 4 settle rounds — clearing is unreliable") and `BasePage.searchAndSelectByName()`.
- **Revert:** revert `BasePage.clearAllChipsFromMultiSelect()` and `BasePage.searchAndSelectByName()` (and the `LeadsPage.clearAllProducts()` wrapper).
- **Commit:** `0c5d3bf`.

### Sandbox Build #147 fixes — 2026-08-25
- **Symptom:** R36/R64 report-count tests and COR7 flaked; Meeting reports failed first Save.
- **Root cause:** `LeadsPage.deleteLead()` lacked network confirmation; coarse ±1-day report window not scoped to the entity; `CompaniesPage.saveEditedCompany()` lacked network confirmation; backend `HTTP 500`/`code: "01403004"` on the first Meeting-report Save (real Kylas bug, tracked outside this repo).
- **Fix:** mirror `deleteDeal()` confirmation; `verifyRunCountForEntity()` optional `filters?` with a unique tag; no-data header race in `getReportTotalFromHeader()`; bounded 2-attempt retry on that exact 500; `saveEditedCompany()` confirmation (verified 22/22 under `--workers=2`).
- **Revert:** revert per-method.
- **Commit:** `73fe067`.

### Reports run-count verification reads the API, not the DOM — 2026-08-26
- **Symptom:** `getApiCountForWindow()` ignored `filters`; run-count read a tooltip; `fillTimeInPicker()` used the runner's local timezone.
- **Root cause:** DOM scrape as authority; missing filter mapping; app interprets the custom range in Asia/Kolkata.
- **Fix:** `armReportDataResponseCapture()`/`sumReportDataResponse()` read `POST /v3/reports/<plural>`; filter map in `getApiCountForWindow()`; `toIstWallClockDate()` for the `narrowWindow` path (verified under `TZ=UTC`).
- **Revert:** revert `ReportsPage.ts` helpers.
- **Commit:** `aefd527`, `0f46591`, `02fe0a2`.

### Fixture setup killed by the CI test timeout — 2026-08-26
- **Symptom:** Tasks RBAC failed with `browser.newContext()` Protocol error, then the retry was killed by the 120s test timeout.
- **Root cause:** `createRolePage()`'s recovery login had no try/catch (only 1 of 2 attempts used); `navigateAndConfirmLoggedIn()`'s worst case exceeded the governing timeout.
- **Fix:** try/catch and fall through; deadline-aware stages (`Date.now() + testInfo.timeout * 0.85`, waits capped to remaining time, fail fast with a diagnostic). Protocol error itself never reproduced (rule 10: hardened, not proven).
- **Revert:** revert `src/fixtures/index.ts` deadline logic.
- **Commit:** `fb50b93`.

### PS6 "browser closed" timeout collision — 2026-09-30
- **Symptom:** `page.reload: Target page, context or browser has been closed` after `list table not visible within 120000ms … reloading and retrying once`.
- **Root cause:** PS6 lacked `test.setTimeout(480000)` so the 120s CI default governed, while `NAVIGATION_TIMEOUT: 120000` made `waitForEntityListPage()`'s internal waits sum to more than that; the outer timeout tore down the context mid-recovery. Not caused by concurrent job count (each job has its own VM).
- **Fix:** added the timeout; `waitForEntityListPage()` is deadline-aware (0.85 × `test.info().timeout`, each wait `max(5000, min(navigation, remaining))`, fail fast under 15000ms).
- **Revert:** revert the deadline logic in `BasePage.waitForEntityListPage()`.
- **Commit:** unknown — see `git log -S'waitForEntityListPage' --since=2026-09-29`.

### Dynamic-import factory race in `leads.spec.ts` — 2026-07
- **Symptom:** Transient module-resolution failure in the delete-lead test.
- **Root cause:** Dynamic `import()` of a factory.
- **Fix:** static import (grep confirmed the only instance).
- **Revert:** n/a.
- **Commit:** unknown — see `git log -S'import(' -- tests/ui/leads/leads.spec.ts`.

### Native `Date` picker detached-element race — 2026-08-10
- **Symptom:** `BasePage.selectDateCustomField()` final day click failed in ~50% of Deal create+edit cycles.
- **Root cause:** Not "previous calendar still closing" (all calendars permanently mounted); suspected rapid-fire fills leaving a React re-render lagging — unconfirmed. A 3-attempt reopen retry had 0% success.
- **Fix:** 1 attempt then typing fallback; warning is expected, self-healing (24/24 verified). Shared by every module with date custom fields.
- **Revert:** revert `selectDateCustomField()`.
- **Commit:** `0c5d3bf`.

### Deals clone: modal left open after Escape, then a false failure from an unrelated toast — 2026-10-09
- **Symptom:** QA run 37733648349 shard 3/5, `deals.spec.ts:362`, 8.5 min (passed on retry): attempt 2's ellipsis click hung until the test timeout. A later local QA run failed after a clone that had worked (deal 435874).
- **Root cause (hang, CONFIRMED from trace and screenshot):** Escape did not close `#editEntityModal`; the swallowed hidden-wait timed out after 10.04 s, and the next unbounded `click` waited behind the backdrop. Why the Name field never showed "Copy" on attempt 1 is unexplained.
- **Root cause (false failure, CONFIRMED screenshot):** `assertNoFormErrors('deal clone form')` matches any `.toast`, and a red "Uhoh! Something didn't work as expected" toast was also on screen. The user states it comes from `GET /v1/ai-agent/workflows/subscribed` (HTTP 400, AI agent feature under development on QA); I did not verify that request-to-toast link.
- **Fix (2026-10-09):** `cloneDeal()` closed the modal via the footer Cancel and waited for hidden; `openEllipsisMenu()` calls are bounded; the clone is verified by outcome (POST 200/201 with an ID, then that deal opened by ID shows the submitted name containing "Copy"), not by scanning for toasts. The toast is neither matched nor hidden.
- **Follow-up (2026-10-18):** the Cancel close could never have matched. The footer Cancel is `<span class="btn btn-outline-primary cursor-pointer">Cancel</span>` inside `div.form-buttons`, not a `<button>`, so the role locator `getByRole('button', {name: 'Cancel'})` can never match it (live DOM dump on staging, admin and restricted identical; stage run 39051544788 and 3 earlier runs timed out on it, per the code comment). Current code: `DealsPage.closeStaleCloneModal()` (`src/modules/deals/DealsPage.ts`) clicks the header X, `cloneModalCloseButton()` = `#editEntityModal button[data-dismiss="modal"]` (first match), with a 5 s click bound and a 10 s wait for the modal to hide; each failure throws an error naming the step. It runs only between attempt 1 and attempt 2 of `cloneDeal()`, when the Name field did not show "Copy" within 20 s. Fixed by commit `c07c7d0`.
- **Verified:** 3/3 local QA runs of the 2026-10-09 change, `--retries=0`, `--workers=2`; the close path ran in none of them (the modal opened first time). Not confirmed that the header-X path has run in a CI run since 2026-10-18.
- **Not fixed:** the same unbounded calls in `LeadsPage`/`ContactsPage`/`CompaniesPage.openEllipsisMenu()`.
- **Revert:** revert the `cloneDeal()`, `closeStaleCloneModal()` and `openEllipsisMenu()` edits in `DealsPage.ts`.


### React-select menu left open blocks the next click, QA only (was KI-35 detail) — 2026-10-07
- **Symptom:** `click` times out with `<div class="css-1dsbpcp"> … subtree intercepts pointer events` (the open menu's `position: fixed; inset: 0` blocker). Run 37733648349: P&S :46/:75 (Units → Active toggle), Dashboard DB27 (assignees → Save), Call Logs `call-logs.spec.ts:273` and `call-logs.rbac.spec.ts:174` (Customer Emotion → Save).
- **Evidence:** QA pick-to-"set" gap 10.1–10.4 s every time (the swallowed 10 s hidden-wait) vs ~0.3 s on stage (`st_113170221174`).
- **Fix:** `BasePage.ensureReactSelectMenuClosed()` ([ADR 0011](../adr/0011-react-select-menu-closed-contract.md)); revert per the ADR. Follow-up 2026-10-09: every other swallowed menu-hidden wait uses it, and `check:conventions` rule `no-swallowed-react-select-menu-wait` flags new ones. Local QA ripple runs: see CHANGELOG; a transient QA window failed Tasks ("data is invalid") and Quotations (HTTP 500), the original code failed the same Tasks test, later runs passed.
- **Verified live QA (2026-10-08, local, `--retries=0`):** Units (CI run 37778400646); DB27 (assignee click to "selected" 2.4 s, was ~12.3 s); Call Logs :174/:273 (pick to Save same millisecond, was blocked 15 s). Neither modal was dismissed.
- **NOT verified:** why QA differs from stage; whether Escape (vs. a natural close inside the 1.5 s grace) closed the menu in DB27/Call Logs, because the primitive does not log which path it took.

### WATCH — Call Logs `selectRandomFromMultiReactSelect()` re-opens with a synthetic `mousedown` — 2026-10-09
- **Status:** low priority; no failure seen in qa 37897275025 or stage 37897319452; cause of any failure unconfirmed, revisit if it fails again. Not changed.
- **What:** it re-opens even if the menu is already open (a 2-pick count, 50% of calls) and never checks that the second option was clicked. React-select closes an open menu on that mousedown (library behaviour, not confirmed on this app).

### KI-44 detail (moved from the active file) — `captureCompanyIdFromResponse()` bare match
- the first 200/201 POST whose URL contains the substring `companies` anywhere (path or query string) outside `/reports/`, during the clone save window, is taken as the clone POST and its `id` (or `data.id`) is returned. Its only caller is `cloneCompany()` (`:1171`); a null id throws "Cloned company ID not captured after save" (fails loudly), but a wrong id would be returned as the clone's id and the next step opens that record by ID. The Deals analogue was confirmed live to match an unrelated `/v4/reports/deals` analytics POST (that one `/reports/` exclusion covers). From the code, no other matching POST is known: `GET /v1/companies/lookup`, the `has-duplicates` GETs and `/v1/search/company` (singular) do not match a POST predicate or the substring. The sibling `captureCompanyCreateOutcome()` (`:776-784`) already uses `/\/v1\/companies\/?(?:\?|$)/`.

### Lead Save click race, Notes panel 400, react-select open — 2026-11-02
- **Symptom:** `call-logs.spec:721` failed twice on sandbox staging (`locator.click` 15 s on `button.save-button`, "element is not enabled" then "detached") although the lead was created (id 173514). `leads.rbac:411` flaked: `GET /notes/relation?...&size=10` (no `targetEntityOwnerId`) answered 400 on panel open and after reload; the test polled 120 s. `leads.spec` "add a pipeline" never saw a menu option (test removed earlier).
- **Root cause:** (1) the 4 s "create request seen" window started before the click, so a loaded runner used it up; the retry clicked the disabled, in-flight button. Reproduced on staging with 6x CPU throttling (old code: warning after 5.8 s, lead 173559 created, second click hung). (2) the Notes panel opened before the lead details loaded. Reproduced on QA and staging by delaying `GET /v1/leads/{id}` by 6 s: 400, never refetched. (3) the pipeline menu case was not reproduced; hardened only.
- **Fix:** window starts after the click, disabled/gone Save counts as submitted; Notes click waits for the lead name in the header and throws with the request if the list still fails; `BasePage.openReactSelectAndWaitForOptions()`. Proof (local, 3 repeats at 2 workers, QA and staging): call-logs:721, page size/sort/Kanban, contact create; lead note tests re-run after the header-signal change: 12 passed on each (3 of them the expected-failure KI-52 test). With `GET /v1/leads/{id}` delayed 6 s the first notes request is now 200 with the owner id. Full spec files were left to sandbox CI.
- **Revert:** see ADR 0014.

### KI-20 / KI-22 closed — `openUserShareTypeSearch()` catch backoff, `saveEditedContact()` confirmation (2026-11-18)
- **KI-20:** the `waitForTimeout(500)` after the `Escape` keypress in `openUserShareTypeSearch()` is gone from `CompaniesPage`, `LeadsPage`, `ContactsPage` and `DealsPage` (B6 per module; verified by grep: no `waitForTimeout` call remains in those four files).
- **KI-22:** `ContactsPage.saveEditedContact()` awaits `PUT /v1/contacts/{id}` through `saveAndAwait` (ADR 0016, B3) and, since 2026-11-18, passes that response to `assertNoFormErrors('contact edit form', saved)`.
- **Not verified here:** the Contacts full spec was not run after the 2026-11-18 change (planned for the sandbox run).

### qa is ahead of stage/prod — COMPAT items (2026-12-28)
Code that serves both app versions carries `COMPAT remove-by 2027-03-01 when <condition>`; no ENV branching.
- **Meetings location id:** qa `1_91_input_location`, staging `1_81_input_location`; `[id$="_input_location"]` (`MeetingsPage.locationInput`, `meetings.spec.ts`) matches 1 element on both. Remove: no condition, the selector works on any version.
- **Quotation layout:** staging calls `GET /v1/quotations/layout/<kind>`; qa serves that and `layouts/<kind>/default` and calls either from load to load. `QuotationsPage.armLayoutLoadCheck` reports a 4xx/5xx on either (it watched only the singular form, so a 4xx on the plural one ended in a 60 s render timeout on `span.add-new-product`). Remove when prod serves the plural layout API.
- **Products layout** (staging `GET /v1/products/layout?view=edit`, qa `/v1/products/layouts/edit/default`): the `/v1/(deals|products)` response listener in `QuotationsPage` already matches both; same condition.
- **Watch, not changed:** `globalSetup.ts` and `sessionCheck.ts` call the old-app `GET /v1/products/layout?view=create`; setup would fail on qa if qa drops it. Change (plural form, or detect which one answers) when qa drops the old endpoint.
- **Not reproduced:** G3/G1/G6, see KI-106 in the active file.

### KI-70 closed — quick-task "Assigned To" menu closes at once (2026-11-17 to 2026-11-19)
- **Symptom:** CO10, COR9, deals.rbac:574, companies.rbac:330, contacts.rbac:174 (sandbox 44258530411, 44361216176): focusin INPUT, menu added, focusout to `BUTTON.assign-to` 4 ms later, menu removed 6 ms after; a second click adds no event.
- **Root cause (app bundle `index.d0a7f5a2…`, quick-task form):** `button.assign-to` opens on `onMouseEnter` and the autofocused input's `onBlur` closes it. The click's mousedown moves focus to the button, so the menu closes; a second click cannot reopen it (no new mouseenter). Due date and Priority also open on mouseenter (no blur handler). The Tasks Add dropdown (tasks.rbac:273) is a Bootstrap click toggle, cause unconfirmed.
- **Fix (2026-11-19):** `BasePage.openMenuAndWaitForItem(..., { openBy: 'hover' })` for Assigned To and due date (pointer parked, `hover()`, one retry). Staging: 20/20 opens of CO10, COR9, companies.rbac:330, contacts.rbac:174, deals.rbac:574.
- **Moved here:** rotated out of the active file to make room. The entry said "close after a clean sandbox run"; a clean sandbox run after the fix was not re-confirmed when it moved.
- **Revert:** drop the `openBy: 'hover'` option at the two call sites.
