# Known Issues — Active

> **Purpose:** The only list of OPEN problems in this repo — one short entry each. Resolved history lives in [known-issues/](./known-issues/README.md); real Kylas product bugs are tracked outside this repo.
> **Read when:** triaging a failure ("is this already known?"), picking up follow-up work, or closing/adding an issue at the end of a task (Definition of Done step 3).
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-30 @ f22146c

**Rules.** Open items only. Entry ≤ 8 lines: Status · Since · What · Evidence / next check · History link. IDs (`KI-nn`) are stable — never renumber. When an item is closed, move a ≤15-line summary to its topic file (template in [CONTRIBUTING_TESTS.md](./CONTRIBUTING_TESTS.md#size-policy)) and delete the entry here. Status: **open** (confirmed, not fixed) · **inconclusive** (investigated, no root cause; do not re-close without new evidence) · **unverified** (carried over, not re-checked against the repo on the date above).

---

## A. Failing / flaky tests

### KI-106 — qa-ahead findings not reproduced: G3 pipeline option detach, G1, G6 (2026-12-28)
- **Status:** open, watch · **Since:** 2026-12-28 · **G3:** `contacts.spec.ts` Add Deal pipeline option detached (qa/stage, Dec 17); 8 runs each on qa and staging did not reproduce it; the Dec 17 traces are gone. The two steps now use `DealsPage.selectDefaultPipeline()`: HARDENED, root cause not confirmed.
- **G1:** no fix in this PR, not reproduced. **G6:** waits for the first-attempt error text of stage run 221; nothing is changed for it.
- **History:** [locators-and-timing.md](./known-issues/locators-and-timing.md) "qa is ahead of stage/prod".

### KI-103 — The task relation targets take 290-345 s to build on a fresh worker under load, documented 75-160 s (2026-12-18, class d + load)
- **Status:** open, not changed (shared code) · **Since:** seen staging 2026-12-18, run-count tests, 4 workers, `--trace on`, `--repeat-each=3`
- **What:** `ensureTaskRelationTargetsForRole` creates about six records one after the other through their full forms (two contacts about 70-95 s each, a company, a deal, a lead, a meeting); fixture `relationTargetsReady` took 326 s and 330 s in two traces. Backend answers were fast (median about 120 ms, none over 1 s, no 429/5xx in the browser traces), each UI step took 2-5 s. No repeated search or retry found in our code.
- **Next check:** time the build on an otherwise idle machine; if still over 160 s, consider building independent records in parallel (touches Tasks, Deals, Meetings consumers: rule 9) or creating them by API.

### KI-98 — Staging 429/5xx under load: retry policy proved offline, sandbox #272 on 2fba162 passed 1048 (class b, 2026-12-09)
- **Status:** hardened, ladder proven offline only · **Since:** 2026-12-09 · **What/limits:** [ADR 0030](./adr/0030-transient-retry-policy-and-load-shaping.md), audit [BACKEND_CALL_AUDIT.md](./BACKEND_CALL_AUDIT.md); the Notes/Reports 0-element cause is open.
- **Evidence:** #271 shard 2: all 102 API 429s in one 60.0 s window (11:53:00.354-11:54:00.002 UTC), the 429 page gave up after 4 refreshes (22-23 s). #272 `leads.rbac.spec.ts:1519`: `createLead` 429 from 18:33:36 to at least 18:34:09, gave up after 4 attempts and 6 s. Now one ladder for the page and every API call: 3/5/8/12/15/15 s (+-15%), 7 attempts on 429 only, Retry-After wins, 90 s per-test budget; confirm on the next shard log. **Sandbox #275 (6d6cda9, 2026-12-15, green):** 12 real Kylas 429s in the formFields contact job, ladder retried 4, recovered 3, gave up 0, 0 failed; the blank-page guard was not needed (0 events).
- **Call-logs list view (closed 2026-12-10):** `call-logs.spec.ts:156` met L68's Kanban view; the app caches the preferred list in IndexedDB `kylasStorage.user.preferredSmartlist` and does not call `GET /v1/search-lists/preferred` on reload, so a context that loaded Kanban keeps it. Fixed on one machine by the shared reader lock (2-worker proof 3/3); other shards stay open (design in CHANGELOG).

### KI-100: closed (all seven fixed, verified clean in sandbox #275), moved verbatim to [locators-and-timing.md](./known-issues/locators-and-timing.md) (2026-12-18, to keep this file under its budget).

### KI-101: closed (deals.rbac 1107, 212, 565, 593 and KS11a verified clean in sandbox #275), moved verbatim to [locators-and-timing.md](./known-issues/locators-and-timing.md) (2026-12-18).

### KI-104 — Rerun shard in qa, stage and main (ADR 0015) is written, off, and unproven on GitHub (2026-12-18)
- **Status:** open · **Since:** 2026-12-18 · **Switches:** `RERUN_SHARD_QA`, `RERUN_SHARD_STAGE`, `RERUN_SHARD_MAIN` (unset = off; cap `RERUN_MAX_TESTS_<QA|STAGE|MAIN>` default 20).
- **What:** the job runs LAST (after shortcuts and formFields), 60 min, `--global-timeout=2400000`; sandbox's own rerun runs BEFORE shortcuts and formFields, so a sandbox proof does not prove the last-placed order. Nothing of ADR 0015 has run on GitHub: the 7 UNVERIFIED points stay open (1-4 and 6 need a real run; 5 and 7 are checked offline or by the commit check).
- **Open design points:** a core shard that died has no blob, so its tests are never selected (the email says INCOMPLETE; no rerun); a whole-file rerun of a serial file ignores a passed predecessor that fails on the rerun; 37 of the 44 failures of qa 49980696960 stopped at the same missing Product control; a cap of 20 refuses that run, an error-signature guard would refuse it at any count (not built).
- **Next check:** the sandbox proof plan in the ADR 0015 amendment of 2026-12-18; then switch qa on first.

### KI-105 — qa run 49980696960 (48e7cc2): 44 failed, 1 flaky, 7 jobs did not run (analysed 2026-12-18 from the failed-job log)
- **Status:** open, mostly **unexplained** · **Since:** 2026-12-17 · **Evidence:** 27 tests (+1 flaky) stop at `Add New product button ... ('Add Deal')` inside `TaskRelationTargets.buildTargets` (tasks, meetings, reports, quotations); 10 at `span.add-new-product` in the Quotation form (`QuotationsPage.ts:935`); 2 contacts at the deal pipeline option (detached/not visible); 5 meetings GPS tests: `[id="1_81_input_location"]` not found after the prediction click (not the Maps call: Places answered).
- **7 jobs (shortcuts + 6 formFields), G7:** `globalSetup` refused a session with 181-184 min left (< 240, ends 17:05:32Z). `renew-session` ran at 05:05:32Z with 719 min left (>= its 480 window), so it correctly did not renew. Inferred, unconfirmed until attempt 2's job list is checked: the late attempt was "Re-run failed jobs", which keeps the earlier `renew-session` result (GitHub's documented behaviour). Fixed 2026-12-30: the failure names the attempt and says "Re-run all jobs"; rule in CI_PIPELINES.
- **Staging 2026-12-18:** the meeting location input persists after the pick and holds the address (`input#1_81_input_location` before and after; Places calls 200), so G4 is not reproduced on staging.
- **Next check:** Add Deal/Add Quotation Product section on qa (layout calls, DOM), the `renew-session` logs of that run, the qa trace of one GPS test (DOM right after the click). Do not patch before the cause is known.

### KI-102 — Sandbox #275: restricted FFRPS24 failed once on the first attempt, passed on retry (flaky, class unexplained, seen once)
- **Status:** open, **unexplained** · **Since:** 2026-12-15 (sandbox #275, 6d6cda9)
- **Evidence:** `FFRPS24 restricted user should confirm a valid Email value is accepted when editing a product` (`productsAndServicesFieldLimits.rbac.spec.ts:887`): `expect(nameInput).not.toHaveValue('')` timed out at 10 s ("element not found"), `ProductsAndServicesPage.ts:779`; passed on retry. No Kylas 429 in its shard. Not the same symptom as the older FFRPS24 failure in [sharding-and-locks.md](./known-issues/sharding-and-locks.md).
- **Next check:** keep its `trace.zip` on a recurrence (was the edit form open but empty, or not open?); no fix guessed.

### KI-97 — Deals: the share-rule page may show every switch off after a save from the page (class a, staging)
- **Status:** open, seen once, not reproduced since · **Since:** 2026-12-08
- **Evidence:** (restricted tab) deal rule saved with update on: PUT 200, the restricted user got it; the reopened page (after 30 s too) shows all switches off. The share POST id is the rule id for leads only: use the row's `#check_<id>`. 2026-12-09: 5 never-saved rules, page = API.

### KI-92 — Fixture POST: one `400 001002` in globalSetup, token valid 0.3 s later; unexplained (sandbox 48043499497)
- **Status:** hardened (name-checked retry, `globalSetup.ts`), root cause not confirmed; no staging run yet · **Since:** 2026-12-08 · [evidence](./known-issues/session-expiry-and-auth.md)

### KI-91 — Three first-attempt setup failures, cause not established (QA 2026-12-08)
- **Status:** open, **unexplained** (not labelled flakes; all passed on re-run) · **Since:** 2026-12-08
- **Evidence:** (1) deals.rbac:559 07:15Z: Add Contact company lookup returned no options 30 s after the company was saved; status not logged. (2) contacts.rbac:469 08:02Z: `GET /v1/contacts/491527` not seen in 15 s, the reload retry failed too; no trace kept. (3) reports.rbac:336 08:23Z (class b, proven): `POST /v3/reports/search` answered HTTP 500; 6/6 on re-run. None is 01503001 or a start-up 429 (the 429s in those runs are Sentry `envelope` posts). (4) 2026-12-09: both fresh logins failed attempt 1 ("no userId"), attempt 2 passed. (5) 2026-12-08 TK28: `page.goto` 60 s timeout, bundles 19-40 s, 1.9 s later. **Next check:** keep `test-results/` before any re-run; on a recurrence read the trace's network for the lookup / detail GET.

### KI-90 — QA custom-field Date picker changes with the frontend build; `selectDateCustomField` knows only the old one (class a, QA 2026-12-08)
- **Status:** open, not fixed (outside the notes work; the helper needs to handle both widgets, a decision) · **Since:** 2026-12-08
- **Evidence:** builds `index.973155bc916142e6` (6/6 fresh Add Lead loads), `55b17866537d8f20`, `7f4d52f9d3ca54bd` render `react-datepicker` + `moment-date-picker` (nav `aria-label` "Previous month"/"Next month", month/year dropdowns); `e3b386f48e136752` (46/46) and `bbf98e22433a8f40` (6/6) render the react-dates one the helper waits for (`BasePage.ts:3419`, 10 s wait for 'Move forward to switch to the next month.'). 9 failures at that line in one day (CO9, deals:559/:977, leads.rbac:474, tasks.spec:129, tasks.rbac:214; 5 traces, all new picker). QA serves different builds within the hour. **Next check:** same probe (open Add Lead, click `customFieldValues.cfDate`).

### KI-85 — Staging: `POST /v1/notes/tasks/related/search` answers 404 `NOT_FOUND`; the lead's Tasks notes tab is empty (class b: staging backend lacks the endpoint)
- **Status:** open (env/backend, for the stage owners); tests adapted · **Since:** 2026-12-07 (QA has the endpoint; the Meetings related endpoint works on staging, NT6 passes)
- **Evidence:** staging NT5 2/2: note saved (`POST /v1/notes/relation` 200), Tasks tab shows "No notes found" after a 404 `{"status":"NOT_FOUND"}`.
- **Tests:** `NotesPage.selectTasksTab()` returns false only for that 404 + NOT_FOUND (warning in the log); NT5 then skips with that reason, NT3 omits its Tasks empty-state check and adds a `skipped-check` annotation (the 404 also renders "No notes found", so it never counts as a pass). On QA both run for real. **Next check:** when the stage owners deploy it, the skip stops by itself.

### KI-84 — `POST /v1/meetings` right after a lead is created: 422 `01503001` "Invalid lead summary response." (app lag, QA)
- **Status:** open (app); `createMeetingOnLead` repeats the POST, capped ([ADR 0014](./adr/0014-definitive-errors-and-ready-signals.md) amendment 2026-12-07) · **Since:** 2026-12-07
- **Evidence (QA):** 8 runs: 7 repeated, 3 needed the 3rd attempt (the cap), 0 exhausted, 0 duplicates. Count: `grep -c "recovered from 01503001"`. Next: app-team repro; remove the repeat when fixed.

### KI-83: open (app + env), moved verbatim to [keyboard-shortcuts.md](./known-issues/keyboard-shortcuts.md) (2026-12-10, to keep this file under its budget).

### KI-82 — A role's display name missing from userNames.json: tests read the wrong page (qa run 47276248898, shard 2, 2026-12-04)
- **Status:** fixed in code, not verified live (no CI run yet) · **Since:** 2026-12-04
- **Symptom / root cause:** shard 2 logged "Could not capture display name for restricted"; quotations.rbac and ui/leads/leads.spec.ts:335 failed after a 60 s click in `getLoggedInUserName`. globalSetup saved the name only if a listener on GET `/v1/users/me` caught it within 2 s, and `getLoggedInUserName` clicked the CURRENT page's `.user-profile-dropdown`, so it could never return another role's name.
- **Fix:** `resolveUserDisplayName(role)` (`src/auth/userDisplayName.ts`): file entry, else GET `/v1/users/me` with THAT role's token, else an Error naming role, file and status; `npm run check:user-display-name`. Close after a green CI run where `restricted` is missing from the listener.

### KI-03 — Quotations "auto-reveal a hidden field" is a timing outlier
- **Status:** open · **Since:** 2026-09-09
- **What:** `@regression admin should auto-reveal a hidden field immediately after editing it, without re-toggling` (`quotations.spec.ts`) and its restricted twin (`quotations.rbac.spec.ts`) run several times longer than the same Hide-Empty-Fields test in every other module. Recurring Companies / Products & Services Hide-Empty-Fields failures in the 2026-09-29 run match the same shape.
- **Next check:** needs the test's own `trace.zip` (CI interleaves two workers' log lines). No guessed fix applied.

### KI-04 — Inconclusive one-off flakes (do not re-close without new evidence)
- **Status:** inconclusive · **Since:** 2026-07-06 … 2026-08-03
- **What:** six one-off flakes (Deals shared-deal Call-log permission; Quotations RBAC ~8-min `openCreateForm()` timeout; call-logs company live-search "no options"; meetings reschedule 3× HTTP 500; tasks RBAC edit-modal hang; meeting-creation 500 / Deals RBAC Task-permission timeout). Detail: [rbac-and-test-isolation.md](./known-issues/rbac-and-test-isolation.md), [locators-and-timing.md](./known-issues/locators-and-timing.md).
- **Watch, 2026-11-25 (sandbox #240, each passed on retry, no change):** `dashboard.rbac:501` DB22, `dashboard.rbac:523` DB23 (dashlet-wizard radios not visible in 120 s), `call-logs.spec:56` (`GET /v1/users/me` never sent).

### KI-05 — Dashboard render race (DB33 / DB36) and the stuck-dashlet symptom
- **Status:** open · **Since:** 2026-09-02
- **What:** `DB33 add Smartlist dashlet for Email` and `DB36 add Grouped Smartlists dashlet for Contact` still intermittently fail after the self-cancelling-retry bug was fixed: DB36's confirmation fetch never fires; DB33's fetch returns 200 but no dashlet paints. Separately, pre-existing Report-type dashlets on the Default dashboard stay on their loading placeholder (root cause never established; deliberately not exercised by any test).
- **Next check:** needs an app-side rendering investigation; suspected client-side paint failure under rapid multi-dashlet adds. History: [dashboard-module.md](./known-issues/dashboard-module.md).

### KI-48 — Quotation form app crash (`getCurrencyId`) blanks the page
- **Status:** open · **Since:** 2026-10-28 (PROD main run 40637702829, Q27)
- **What:** uncaught `TypeError` in `getCurrencyId` blanks the page after the layout GET (200). QA `quotations.spec.ts:620`/`:640` were not this crash (KI-49).
- **Detail:** [rate-limits-and-error-pages.md](./known-issues/rate-limits-and-error-pages.md).

### KI-49 — Backend DNS failures: HTTP 400 "Failed to resolve 'sd-…'" (QA, once on staging)
- **Status:** open, environment · **Since:** 2026-10-27 (QA run 40477938102); staging 2026-10-29
- **What:** HTTP 400 `000000` "Failed to resolve '…' and search domain query" / "Connection prematurely closed BEFORE response" on `POST /v1/contacts/`, `GET /v1/quotations/layout/{list,create}` and (staging) `POST /v1/quotations/`. Detail: [rate-limits-and-error-pages.md](./known-issues/rate-limits-and-error-pages.md).

### KI-51 — Sandbox 40821683680: cross-shard admin session storm
- **Status:** open; measured 2026-11-04: a new login does NOT invalidate other access tokens; the mid-run refresh path (`GET /v1/tokens/refresh/`) is untested; re-login storm addressed by ADR 0016 S1/S2 (not yet proven under the 10-worker sandbox load) · **Since:** 2026-10-29
- **What:** all shards share one admin; shard 3 re-logged in proactively (595 s left) and shards 1, 2, 4 saw `Session expiry detected` within 3 s, re-logging in for 8 min. **Next:** does a new admin login kill older tokens on staging? Should CI refresh admin at all? [session-expiry-and-auth.md](./known-issues/session-expiry-and-auth.md).

### KI-72 — Task relation picked a record another shard deleted: fixed, summary in [rbac-and-test-isolation.md](./known-issues/rbac-and-test-isolation.md)
- **Open:** a limiter change is unproven; the quotations list-layout 429 is not recovered.

### KI-78 — Ctrl K "Keyboard shortcuts" announcement covers the page (QA, 2026-11-27)
- **Status:** second fix 2026-12-01, **not yet verified on QA** (offline `check:fail-fast` only; the first fix was verified 2026-11-27) · **Since:** 2026-11-27 (qa run 46019807812: 48 of 66 failures, `<div class="shortcuts-intro-layer">` "intercepts pointer events" on raw `locator.click`, mostly RBAC specs)
- **Root cause:** globalSetup's login (`establishRole`) never dismissed the pop-up, so saved states lacked `kylas.keyboardShortcuts={"seen":[userId]}`; BasePage guards check once before a BasePage click and miss raw clicks. Live (QA): `div.shortcuts-intro[role=dialog]`; its buttons, Esc and Enter mark it seen; browser-only. Staging/prod unknown.
- **Fix:** (1) `establishRole`, `AuthManager` UI logins and `reauthenticatePage` dismiss it (`ensureIntroSeen`, else write the user into `seen`); `saveGuardedStorageState(..., { requireIntroSeen: true })` refuses an unmarked state ([ADR 0020](./adr/0020-intro-popup-at-source-and-context-handler.md)); (2) `installIntroPopupGuard(context)` (opt-out `test.use({ introPopupGuard: false })`). Not covered: raw `page.keyboard.*`. **Next check:** one QA run: no "intercepts pointer events".

### KI-75, KI-76 and KI-77: open billing/account items in [reporting-and-notifications.md](./known-issues/reporting-and-notifications.md) (moved there verbatim on 2026-12-08 to keep this file inside 30k).

### KI-74 — Staging: `POST /v1/deals/` sent, then `net::ERR_FAILED` (2026-11-25)
- **Status:** open, Kylas/environment side · **Since:** 2026-11-25
- **What:** sandbox #240 `deals.rbac:1518`: create sent +281 ms, no answer for 120 s, `net::ERR_FAILED`; passed on retry. The request left the browser, so not a lost click; see KI-71 for the stall pattern.

### KI-71 — Staging-wide API stalls (2026-11-18/19): open, environment; moved verbatim to [known-issues/watch-items.md](./known-issues/watch-items.md) (2026-12-07)

### KI-69 — Restricted owner's lead menu without "Delete" (2026-11-16)
- **Status:** open, cause found, fix awaiting verification · **Since:** staging `leads.rbac.spec.ts:762` (12/12 fail), 698
- **What:** own lead's ellipsis menu had only "Clone" and "Trigger Sequence" although the API said `recordActions.delete: true`. Cause: `restricted.json` (re-auth of a signed-out page, 17:04Z) lacked `userId/tenantId/userName/slingApp`; rebuilt: both pass 2/2. Fix: state guard + globalSetup key check (ADR 0017); close after the next full runs.

### KI-63, KI-64, KI-67 and KI-68: open, moved verbatim to [watch-items.md](./known-issues/watch-items.md) on 2026-12-09 to keep this file inside 30k.

### KI-66: open, moved verbatim to [products-and-services.md](./known-issues/products-and-services.md) on 2026-12-08 to keep this file inside 30k.

### KI-65: open, moved verbatim to [products-and-services.md](./known-issues/products-and-services.md) on 2026-12-08 to keep this file inside 30k.

### KI-62 — App crash `QuotationApprovalStateFieldValue` on a freshly loaded company page with quotations (2026-11-05)
- **Status:** open, app (not reported, owner decision plan section 8); test avoids the trigger · **Since:** 2026-11-04
- **What:** loading `/sales/companies/details/{id}` by URL after a quotation exists throws `TypeError: Cannot read properties of undefined (reading 'find')`; the Quotations card never renders. CO12 verifies in place and fails 2 s after an uncaught page error (ADR 0016). **Next:** reload a company with a quotation 10x; if it persists, give Kylas the stack.

### KI-61 — QA deal search stopped indexing new deals (2026-11-04): "Related Deals (0)", deal tests fail
- **Status:** open, environment (QA backend) · **Since:** 2026-11-04
- **What:** deals created after 11:25 UTC (all returned by `GET /v1/deals/{id}`) were absent from `POST /v1/search/deal` 3.5 h later, so the company page's Related Deals card showed 0. `companies.spec.ts:331`, `:387`, `contacts.spec.ts:318` failed 2/2; `companies.spec.ts:248` and `contacts.spec.ts:244` about half the time. No wait passes a stalled index.
- **Next check:** repeat the search by ids when QA's indexer is restored; if the lag is seconds again, add a bounded re-issue of the app's own search (plan batch B3). [rate-limits-and-error-pages.md](./known-issues/rate-limits-and-error-pages.md).

### KI-52 — A lead shared READ-ONLY still lets the restricted user delete the admin's note and add tasks via the API
- **Status:** open — Kylas [SD-32157](https://kylas.atlassian.net/browse/SD-32157) (notes), [SD-32158](https://kylas.atlassian.net/browse/SD-32158) (tasks) · **Since:** 2026-10-30
- **What:** with a `read`-only rule: note ADD fixed on QA 2026-11-18 (401 `000004`; staging/prod still 200); DELETE of the admin's note still 200 on QA (SD-32157); task create 200. [rbac-and-test-isolation.md](./known-issues/rbac-and-test-isolation.md).
- **Tests:** `leads.rbac.spec.ts` L77, L80, L79 decide at run time (`applyKnownBugVerdict`, `src/utils/knownIssue.ts`): accepted = expected failure, refused = pass + annotation to add the env to `KNOWN_BUG_FIX_CONFIRMED_ENVS`. Close when all three are strict ([RUNBOOK](./RUNBOOK.md#when-it-is-an-app-bug)).

### KI-57 — `assertNoFormErrors()` reads ANY error toast, including ones from unrelated requests
- **Status:** open (fixed only for company clone) · **Since:** 2026-10-30
- **What:** the company clone saved while the Related Deals widget toasted an error (`POST /v4/reports/deals` 400 000000) and the test failed with "Validation errors found in company clone form". Fixed for `cloneCompany()`; `failedWriteTracker` skips POSTed reads (`/reports/`, `/search`); ~90 other callers keep the shape.

### KI-58 — Staging: lead and contact creates return 400 000000
- **Status:** open, root cause not confirmed (backend/config suspected) · **Since:** 2026-10-30 (uniqueness set to EMAIL_PHONE)
- **What:** staging `POST /v1/leads/` answers 400 `{"code":"000000","message":"Unexpected error occurred!!"}` for a valid payload. 2026-10-30: every create with an e-mail or phone (`leads.spec:141`, sandbox #240). 2026-12-09 06:27Z: once (L10 set-up), 6 x 200 for the same payload a minute later: intermittent, class b. Needs the backend log; not retried (ADR 0014).

### KI-59 — Unverified siblings of the 2026-11-02 sandbox fixes
- **Status:** open, watch · **Since:** 2026-11-02
- **What:** Notes-panel clicks in Contacts/Companies/Deals do not wait for the entity header; other modules keep their own react-select pickers. Lead page size/sort/view are shared per-user state (staging 2026-11-16: L68 switched admin to Kanban while L65 sorted); mitigated 2026-11-18 inside `leads.spec.ts` only (`leadListPreferences.ts` lock); other lead specs on other shards are not covered; own-smart-list isolation is impossible (`mark-as-preferred`). Detail: [locators-and-timing.md](./known-issues/locators-and-timing.md).

### KI-60 — Staging report-save 500 `01403004` (Lead reports too) and quotation-save timing (2026-11-03)
- **Status:** open · **Since:** 2026-11-03 (sandbox, staging)
- **What:** `POST /v3/reports` 500 `01403004` hits Save As and Lead reports (seen again 2026-11-19: 9 in 18 min; 2026-11-25); Save As has one retry on exactly 500 + `01403004`, after a name check (ADR 0017); an unavailable check fails by name. Product control stays disabled if `GET /v1/deals/{id}` fails (labelled fast failure). 400 "Connection prematurely closed BEFORE response" on a quotation save is KI-49, not retried. `quotations.rbac` edit-shared "Save toast not visible": hardened, cause unconfirmed, needs a trace.

---

## B. Infrastructure and CI

### KI-95 — `polish()` heading rule in EmailTemplate never matches (2026-12-09)
- **Status:** left unfixed by the owner · [detail](./known-issues/reporting-and-notifications.md#email-navigation-findings-2026-12-09)

### KI-96 — No hook or workflow runs the email `check:` scripts (2026-12-09)
- **Status:** proposal only · [detail](./known-issues/reporting-and-notifications.md#email-navigation-findings-2026-12-09)

### KI-94 — An `upload-artifact` network timeout (ETIMEDOUT) failed a job after its tests passed; the merge said INCOMPLETE (2026-12-08)
- **Status:** hardened in qa, stage, main, sandbox; **not yet seen in a run**; cause (runner to artifact service) is not ours · **Evidence:** reported by the owner: the formFields (task) job went red after its tests passed and `merge-and-report` reported the run INCOMPLETE (run 48048885037, job playwright-formFields (task), job id 147483390452: the `upload-artifact` step failed with ETIMEDOUT after its tests passed).
- **Fix:** every upload has an `id`, `continue-on-error: true` and `overwrite: true`; the merge inputs (`blob-report`, `misc-errors`, `rerun-blob`, `rerun-manifest`) get an identical retry step that fails the job if it fails too. `npm run check:ci-uploads`. Sandbox downloads `rerun-misc-errors-sandbox` by `pattern`. See [CI_PIPELINES.md](CI_PIPELINES.md) §4.5.
- **Unproven:** the retry path has not run; whether a timed-out first upload leaves a same-name artifact behind is not documented (`overwrite: true` covers both); zero-match `pattern` is read from the action's source, not seen. **Next check:** a run with an upload failure shows the first step red, "Retry upload of ..." green.

### KI-89: open, moved verbatim to [watch-items.md](./known-issues/watch-items.md) (2026-12-10, to keep this file under its budget).
### KI-88: open, moved verbatim to [watch-items.md](./known-issues/watch-items.md) (2026-12-10, to keep this file under its budget).
### KI-87: open, moved verbatim to [watch-items.md](./known-issues/watch-items.md) (2026-12-10, to keep this file under its budget).
### KI-81 — CI started on a short inherited session; the 001002 recovery unlinked a fresh state (qa 47025408944, stage 47025905352, 2026-12-03)
- **Status:** fixed in code ([ADR 0022](./adr/0022-ci-session-window-renew-guard-and-state-replace.md)), **not yet run in CI** (state replace: hardened, unproven) · **Since:** 2026-12-03
- **What:** a login in a live session returns the same token: both runs adopted one a local run left 11 h earlier (72-82 min left); the app's refresh answered `001002` ~12 min before its end and the recovery unlinked a state saved 1.7 s earlier by another worker. Detail: [session-expiry-and-auth.md](./known-issues/session-expiry-and-auth.md).
- **Fix:** `renew-session` in qa and stage (sandbox too); opt-in `SESSION_ENFORCE_WINDOW=1`; a rejected state is replaced by a login, never unlinked. **Gaps:** `main.yml`, `prod.yml`, Jenkins have no renewal; a `dev.yml` smoke running while a qa start logs the account out can fail with `001002` (re-run it).
- **Next check:** first qa/stage runs: `renew-session` "OK"/"renewed", no lone "Storage state cleared", any "replaced-same-token".

### KI-79, KI-86 and KI-93: watch items in [watch-items.md](./known-issues/watch-items.md) (moved there verbatim on 2026-12-08 to keep this file inside 30k).

### KI-40 / KI-41 / KI-42 and the Call Logs re-open note: watch items in [reports-module.md](./known-issues/reports-module.md), [products-and-services.md](./known-issues/products-and-services.md) and [locators-and-timing.md](./known-issues/locators-and-timing.md).

---

## D. Accepted behavior / decisions needed

- **KI-79 — formFields tests tagged `@smoke @prodSafe` but not `@regression`** (18 tests: FF…1 to 3 for company, contact, deal, lead, productsAndServices, task). Status: decision needed · Since: 2026-11-26. A `--grep @regression` run skips them; tagging them changes the formFields matrix in regression selections. `check:conventions` rule `missing-regression-tag` allows these 6 files through `MISSING_REGRESSION_ALLOWLIST`; remove the entries when decided.
- **KI-78 — the parser keeps a second leading tag in `TestResult.title`** (`@prodSafe admin: ...`, 41 tests). Status: accepted · Since: 2026-11-26. `ReportParser` strips only the first tag because run history keys on the title (`normalizeTestTitle`); changing it would reset recurring-flaky history for those 41 tests once. The email strips every leading tag for display only.
- **Moved verbatim to [known-issues/watch-items.md](./known-issues/watch-items.md), still open, IDs stable:** KI-11, 16, 21, 23-26, 35, 44, 50, 53/54/55 (2026-11-26); KI-30 to KI-33 (2026-11-18). **KI-80** (six Kylas shortcut quirks the tests avoid) moved verbatim to [known-issues/keyboard-shortcuts.md](./known-issues/keyboard-shortcuts.md) (2026-12-02).
- **Watch items moved to watch-items.md (2026-11-04), still open, IDs stable:** KI-01, 02, 06, 07, 12, 13, 14, 15, 18, 19, 34, 36, 37, 38, 45, 46, 47 (status and next check live in [watch-items-2026-11.md](./known-issues/watch-items-2026-11.md), rotated there 2026-12-09).
