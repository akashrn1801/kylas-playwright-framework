# Known Issues — Active

> **Purpose:** The only list of OPEN problems in this repo — one short entry each. Resolved history lives in [known-issues/](./known-issues/README.md); real Kylas product bugs are tracked outside this repo.
> **Read when:** triaging a failure ("is this already known?"), picking up follow-up work, or closing/adding an issue at the end of a task (Definition of Done step 3).
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-07 @ 0853149

**Rules.** Open items only. Entry ≤ 8 lines: Status · Since · What · Evidence / next check · History link. IDs (`KI-nn`) are stable — never renumber. When an item is closed, move a ≤15-line summary to its topic file (template in [CONTRIBUTING_TESTS.md](./CONTRIBUTING_TESTS.md#size-policy)) and delete the entry here. Status: **open** (confirmed, not fixed) · **inconclusive** (investigated, no root cause; do not re-close without new evidence) · **unverified** (carried over, not re-checked against the repo on the date above).

---

## A. Failing / flaky tests

### KI-83 — Shortcuts: `g` chords inert until the nav list loads; keys dropped before the key listener; QA shell 404s; staging 429s and slow start-up; j/k lose list context on reload
- **Status:** open (app + env); tests hardened (nav-list wait, KS13 gates, KS11 intro signal, 429 recovery, [ADR 0024](adr/0024-shortcuts-bounded-429-recovery-exception-to-no-retries.md)) · **Since:** 2026-12-04 · **Evidence:** staging 2026-12-07 (KS6g/KS11b traces, probe, bundle), staging log 2026-12-04
- **What (1, app, found):** the `g` chords exist only for items of the nav list (`GET /v1/ui/apps/settings`, or IndexedDB); until it is in only `g s` works, the rest are silently ignored, while Ctrl+K already works. KS6g (staging, 2 workers): list answered ~+14.5 s, `g` `m` pressed +13.9 s. Probe (cold context, call delayed 5 s): `g l` before 0/6, after 6/6. Fits 2026-12-04 (`g s` passed, others failed).. App owners: inert while the nav loads, intended? "Profile disabled" and "Loading..." in aria snapshots are NOT signals (header `aria-disabled` and the table overlay are always there).
- **What (2-3, env):** QA bundle 404s, staging 429 bursts (ForbiddenHome, `createLead`), slow staging start-up (KS11b ~14 s, no 429; the intro opens 1.5 s after `users/me`): see [known-issues/keyboard-shortcuts.md](known-issues/keyboard-shortcuts.md).
- **What (4, app + core race):** `j` on a list-opened lead is dropped until its `notes/relation` and `tasks/relation` responses are in, and after any details-page reload; `BasePage.waitForEntityDetailPage` can reload after the response had arrived, dropping the list context. Inferred. Test hardened (`skipDriftReload`); a core fix needs a ripple check and a full regression.
- **Not explained:** KS5f, KS10c, KS10e, KS2 first attempts; one 31 s "Loading..." in a probe: not reproduced.
- **Next check:** staging shortcuts job; count `grep -c "recovered from"`.

### KI-82 — A role's display name missing from userNames.json: tests read the wrong page (qa run 47276248898, shard 2, 2026-12-04)
- **Status:** fixed in code, not verified live (no CI run yet) · **Since:** 2026-12-04
- **Symptom:** shard 2 logged "Could not capture display name for restricted"; quotations.rbac 75/422/578/614 and ui/leads/leads.spec.ts:335 failed after a 60 s click timeout in `getLoggedInUserName`. Shards 3-5 captured the name.
- **Root cause:** (1) globalSetup saved the name only if a listener on the page's GET `/v1/users/me` had caught it within a 2 s poll (a network-event timing). (2) `BasePage.getLoggedInUserName` then clicked `.user-profile-dropdown` on the CURRENT page: for `getLoggedInUserName('restricted')` called on an admin page it can never return the restricted name (and returns the admin's when the menu opens).
- **Fix:** `src/auth/userDisplayName.ts` `resolveUserDisplayName(role)`: file entry, else GET `/v1/users/me` with THAT role's saved token (written back, other roles kept), else an Error naming role, file path and status. `getLoggedInUserName` uses it (DOM path deleted); globalSetup calls it (`refresh: true`) when the listener caught nothing. `npm run check:user-display-name` (offline). Close after a green CI run where `restricted` is missing from the listener.

### KI-03 — Quotations "auto-reveal a hidden field" is a timing outlier
- **Status:** open · **Since:** 2026-09-09
- **What:** `@regression admin should auto-reveal a hidden field immediately after editing it, without re-toggling` (`quotations.spec.ts`) and its restricted twin (`quotations.rbac.spec.ts`) run several times longer than the same Hide-Empty-Fields test in every other module. Recurring Companies / Products & Services Hide-Empty-Fields failures in the 2026-09-29 run match the same shape.
- **Next check:** needs the test's own `trace.zip` (CI interleaves two workers' log lines, so the log alone cannot isolate the slow step). No guessed fix applied.

### KI-04 — Inconclusive one-off flakes (do not re-close without new evidence)
- **Status:** inconclusive · **Since:** 2026-07-06 … 2026-08-03
- **What:** six one-off flakes (Deals shared-deal Call-log permission; Quotations RBAC ~8-min `openCreateForm()` timeout; call-logs company live-search "no options"; meetings reschedule 3× HTTP 500; tasks RBAC edit-modal hang; meeting-creation 500 / Deals RBAC Task-permission timeout), each a single or unreproducible occurrence. Detail: [rbac-and-test-isolation.md](./known-issues/rbac-and-test-isolation.md), [locators-and-timing.md](./known-issues/locators-and-timing.md).
- **Watch, 2026-11-25 (sandbox #240, each passed on retry, cause unclear, no change):** `dashboard.rbac:501` DB22 ("Target page ... closed" waiting for `.dashboard-header h2`: the test ran out of time); `dashboard.rbac:523` DB23 (dashlet-wizard radios not visible in 120 s); `call-logs.spec:56` (`GET /v1/users/me` never sent after the page's 3 requests were aborted).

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
- **Status:** open; measured 2026-11-04 on QA and staging: a new login does NOT invalidate other access tokens; the mid-run refresh path (`GET /v1/tokens/refresh/`) is untested; per-worker re-login storm addressed by ADR 0016 S1/S2 (code on this branch, not yet proven under the 10-worker sandbox load) · **Since:** 2026-10-29
- **What:** all shards share one admin; shard 3 proactively re-logged in (595 s left) at 05:26:50 and shards 1, 2, 4 saw `Session expiry detected` within 3 s, re-logging in until 05:34. First `/sales/` race capped; the storm is untouched.
- **Ask / next check:** does a new admin login kill older tokens on staging? Should CI refresh admin at all? [session-expiry-and-auth.md](./known-issues/session-expiry-and-auth.md).

### KI-72 — Task relation picked a record another shard deleted: fixed, summary in [rbac-and-test-isolation.md](./known-issues/rbac-and-test-isolation.md)
- **Open:** a limiter change is unproven; the quotations list-layout 429 is not recovered.

### KI-78 — Ctrl K "Keyboard shortcuts" announcement covers the page (QA, 2026-11-27)
- **Status:** second fix 2026-12-01, **not yet verified on QA** (offline `check:fail-fast` only; the first fix was verified on QA 2026-11-27) · **Since:** 2026-11-27 (dev smoke 45807808557: 15 of 51; qa run 46019807812: 48 of 66 failures, `<div class="shortcuts-intro-layer">` "intercepts pointer events" on raw `locator.click` in page objects, mostly RBAC specs)
- **Root cause (run 46019807812):** globalSetup's own login (`establishRole`) never dismissed the pop-up, so every saved state lacked `kylas.keyboardShortcuts={"seen":[userId]}` and each test context started with it pending; BasePage guards check once before a BasePage click and miss raw clicks (`TasksPage:578`, `DealsPage:2820`, `ContactsPage:1274`, `LeadsPage:2227/3197/3226`).
- **Probed live (QA, both users):** `div.shortcuts-intro[role=dialog]`; Try it now / See all shortcuts / Maybe later / Shortcut settings, Esc and Enter also mark it seen; browser-only, a new login shows it again. Staging/prod unknown (the state check skips an environment without the header palette button).
- **Fix:** (1) `establishRole` and both `AuthManager` UI logins call `ensureIntroSeen` (dismiss up to 8 s, else write the user into `seen` directly; throws only without a userId), `reauthenticatePage` dismisses, and `saveGuardedStorageState(..., { requireIntroSeen: true })` refuses an unmarked state ([ADR 0020](./adr/0020-intro-popup-at-source-and-context-handler.md)); (2) `installIntroPopupGuard(context)` (locator handler on every page of every test context, new tabs included); opt-out `test.use({ introPopupGuard: false })` for the intro tests; (3) BasePage guards unchanged. Not covered: raw `page.keyboard.*`.
- **Next check:** one QA run: no "intercepts pointer events"; globalSetup logs the dismissal or "wrote user ... into kylas.keyboardShortcuts.seen directly"; "(context safety net)" lines show what the handler caught.

### KI-77 — Billing usage has no refresh time, and live search totals differ from the billing counts (QA, 2026-11-26)
- **Status:** open, observed on QA, not reported to Kylas · **Since:** 2026-11-26
- **What:** `GET /v1/tenants/usage` `updatedAt` equals `renewalAt` (21 May 2027) on every read, so it is not a refresh time; the page's "Data shown until" shows today's date. Tasks, meetings, call logs and quotations: live search total = billing count; leads, deals, contacts, companies: 410, 1, 36, 40 lower (search index); notes 2,805 against 561.
- **Effect:** the email shows no refresh time and counts "created" as live-after minus live-before ([ADR 0019](./adr/0019-capacity-gate-before-any-test.md)). Not confirmed: that creates reach billing only at the nightly refresh (needs a run that creates).

### KI-76 — "Upgrade your plan" modal after Add: 57 tests "locator not found" (2026-11-26)
- **Status:** open, account side; selectors **unverified** · **Since:** 2026-11-26
- **What:** reported, not reproduced; `BasePage` names any open modal (signature `account-plan-limit`). **Next:** capture its DOM.

### KI-75 — Restricted user reads `GET /v1/tenants/usage` (HTTP 200) (2026-11-26)
- **Status:** open, Kylas bug, **not yet reported** · **Since:** 2026-11-26 (QA)
- **Test:** `billing.rbac.spec.ts` BLR2 (`BILLING-USAGE:restricted-read`): accepted = expected failure.

### KI-74 — Staging: `POST /v1/deals/` sent, then `net::ERR_FAILED` (2026-11-25)
- **Status:** open, Kylas/environment side · **Since:** 2026-11-25
- **What:** sandbox #240 `deals.rbac:1518`: create sent +281 ms, no answer for 120 s, `net::ERR_FAILED`; passed on retry. The request left the browser, so not a lost click; see KI-71 for the stall pattern.

### KI-71 — Staging-wide API stalls (2026-11-18/19): open, environment; moved verbatim to [known-issues/watch-items.md](./known-issues/watch-items.md) (2026-12-07)

### KI-69 — Restricted owner's lead menu without "Delete" (2026-11-16)
- **Status:** open, cause found, fix awaiting verification · **Since:** staging `leads.rbac.spec.ts:762` (12/12 fail), 698
- **What:** own lead's ellipsis menu had only "Clone" and "Trigger Sequence" although the API said `recordActions.delete: true`. Cause: `restricted.json` (re-auth of a signed-out page, 17:04Z) lacked `userId/tenantId/userName/slingApp`; rebuilt: both pass 2/2. Fix: state guard + globalSetup key check (ADR 0017); close after the next full runs.

### KI-68 — App shell stuck on "Loading" after a direct-URL navigation (2026-11-16)
- **Status:** open, intermittent, backend/network side proven by the network log · **Since:** staging `leads.rbac.spec.ts:744` x24 (2 of 24)
- **What:** after `goto /sales/leads/details/<id>` the page stayed on the splash: `GET /v1/entities/label` and `/v1/tenants` were never answered (HAR -1), so no lead GET followed; `waitForLeadDetailsPage()` failed by name.

### KI-67 — Clone lead form: Last Name sometimes loses the " Copy" pre-fill (2026-11-16)
- **Status:** open, tracked; tests do not fail on it (owner 2026-11-17: not an app bug) · **Since:** sandbox 38855451748 (2026-10-16); staging 2/24, 3/24 at 4 workers
- **What:** probe (store hook, traced, restricted): passing opens (38/38): FORM_SUCCESS(44) -> INITIALIZE(42) 3-21 ms later -> `CHANGE lastName "X Copy"` after the fields register. The failing open (1 of 39): CHANGE +484 ms (no field registered), then INITIALIZE(42) +508 (47 ms after FORM_SUCCESS(44)): Copy gone.
- **Test:** `cloneLead(original)` must pass: "Clone Lead" form open, original first name in it, save gives a NEW id. A missing " Copy" only adds a `known-issue` annotation + warning.

### KI-66 — Deal edit: Actual Total not recalculated after a product attach; 3 tests re-enabled with a runtime verdict (2026-11-18)
- **Status:** open; PS14, PS11 and D51 re-enabled 2026-11-19 (`test.fixme` removed; stuck attach = expected failure with the KI-66 annotation, anything else red); app edit-form race, not reported to Kylas for now · **Since:** 2026-10-09 (QA), 2026-11-16, 2026-11-18
- **Tests:** P&S PS14 / PS11 (`:161`) and D51 (`deals.spec.ts`, 11 installments): pick the admin-owned product on a deal during edit, Distribute Equally -> "Yes, Proceed" -> Save. Kept: `DealsPage.updateDealAttachingProduct` (runtime known-bug verdict) and the `updateDeal` guard.
- **Issue:** when the edit form's cached layout and the deal GET land together, `formFieldIndex` is never built, so `isActualValueFieldPresent` is false: Estimated updates, Actual Total and the banner do not, Save -> 400 `01001091`. Probe: 4/4 stuck runs never saw `layoutLoading=true`. Not tied to installment count; not reproduced manually.
- **At risk, same race:** `deals.spec.ts` "admin should distribute unallocated amount equally after adding a product…": apply the same `updateDealAttachingProduct` verdict if it fails with the KI-66 message.

### KI-65 — `productFixtureNeed` skips product fixtures when a file filter carries a `:line` suffix (2026-11-16)
- **Status:** open, not fixed (workaround below) · **Since:** found 2026-11-16 reproducing sandbox run 42064754304
- **What:** `npx playwright test tests/ui/productsAndServices/productsAndServices.spec.ts:264 ...` logs `Product fixtures: SKIPPED — file filters [...:264 ...] match none of 16 fixture-needing specs`, then the tests fail `getProductFixture: no fixture file found for ENV=staging`: `extractFileFilters` keeps the `:264` suffix, so the filter never matches a spec path (the unsafe "wrong skip" direction).
- **Next check:** strip a trailing `:\d+` (and `:\d+:\d+`) from each filter in `extractFileFilters`; add a case to its unit check. Workaround: file path + `--grep`.

### KI-64 — `assertNoFormErrors` 1.5 s grace sleep and per-module sleeps remain (2026-11-05)
- **Status:** open, deliberate leftover (ADR 0016, B3; sleeps go to B6) · **Since:** 2026-11-04 plan RC4
- **What:** `BasePage.assertNoFormErrors(context, confirmedSave?)` skips the 1.5 s pause only when the caller passes its confirmed save response (Tasks edit, due-date; Contacts edit; Meetings create; Call Logs edit). Others keep the pause. Other `waitForTimeout` left: ADR 0014 backoffs (`BasePage` ~1041, `authManager` ~167).
- **Next check:** migrate the other callers to pass their `saveAndAwait` response; never raise the 1.5 s.

### KI-63 — `BasePage.click()` legs stack to ~150 s worst case (2026-11-05)
- **Status:** open, deliberate leftover (ADR 0016, B2) · **Since:** 2026-11-04 plan RC1
- **What:** render wait (60 s) + click (15 s) + recovery render wait (60 s) + click (15 s) can exceed the 120 s CI test budget; the test then fails as "Test timeout" without the named step. Not merged into one deadline because that would cut a slow-but-healthy recovery.
- **Mitigation:** the sign-out racer starts recovery within seconds, so the second leg normally has its full budget; CI `actionTimeout` is now 60 s (was 90 s).
- **Next check:** after the sandbox 10-worker run, grep for "Test timeout of 120000ms" whose last step is a `click`.

### KI-62 — App crash `QuotationApprovalStateFieldValue` on a freshly loaded company page with quotations (2026-11-05)
- **Status:** open, app (not reported, owner decision plan section 8); test avoids the trigger · **Since:** 2026-11-04
- **What:** loading `/sales/companies/details/{id}` by URL after a quotation exists throws `TypeError: Cannot read properties of undefined (reading 'find')`; the Quotations card never renders (staging companies.spec:248 failed 3 of 5 with the old reload step, QA 3 of 8). CO12 now verifies in place and fails 2 s after an uncaught page error (ADR 0016).
- **Next check:** reload a company with a quotation 10x; if it persists, give Kylas the stack.

### KI-61 — QA deal search stopped indexing new deals (2026-11-04): "Related Deals (0)", deal tests fail
- **Status:** open, environment (QA backend) · **Since:** 2026-11-04
- **What:** deals created after 11:25 UTC (ids 437935-437952, all returned by `GET /v1/deals/{id}`) were still absent from `POST /v1/search/deal` 3.5 h later; company/contact/lead search were current. The company page's Related Deals card therefore showed 0 after every create.
- **Tests:** `companies.spec.ts:331`, `:387`, `contacts.spec.ts:318` failed 2/2; `companies.spec.ts:248` and `contacts.spec.ts:244` pass about half the time (not attributed). No wait can pass while the index is stalled.
- **Next check:** repeat the search by ids when QA's indexer is restored; if the lag is seconds again, add a bounded re-issue of the app's own search (plan batch B3). [rate-limits-and-error-pages.md](./known-issues/rate-limits-and-error-pages.md).

### KI-52 — A lead shared READ-ONLY still lets the restricted user delete the admin's note and add tasks via the API
- **Status:** open — Kylas [SD-32157](https://kylas.atlassian.net/browse/SD-32157) (notes), [SD-32158](https://kylas.atlassian.net/browse/SD-32158) (tasks) · **Since:** 2026-10-30
- **What:** with a `read`-only rule: note ADD fixed on QA 2026-11-18 (401 `000004`; staging/prod still 200); DELETE of the admin's note still 200 on QA (SD-32157); task create 200. [rbac-and-test-isolation.md](./known-issues/rbac-and-test-isolation.md).
- **Tests:** `leads.rbac.spec.ts` L77, L80, L79 decide at run time (`applyKnownBugVerdict`, `src/utils/knownIssue.ts`): accepted = expected failure, refused = pass + annotation to add the env to `KNOWN_BUG_FIX_CONFIRMED_ENVS`. Close when all three are strict ([RUNBOOK](./RUNBOOK.md#when-it-is-an-app-bug)).

### KI-57 — `assertNoFormErrors()` reads ANY error toast, including ones from unrelated requests
- **Status:** open (fixed only for company clone) · **Since:** 2026-10-30
- **What:** the company clone saved ("Company cloned (Company ID: 272255)") while the Related Deals widget toasted an error (`POST /v4/reports/deals` 400 000000); the test failed with "Validation errors found in company clone form"; reproduced by forcing it to fail. Fixed for `cloneCompany()`; `failedWriteTracker` skips POSTed reads (`/reports/`, `/search` 2026-12-04); ~90 other callers keep the shape.

### KI-58 — Staging: lead and contact creates with an e-mail or phone return 400 000000
- **Status:** open, root cause not confirmed (backend/config suspected) · **Since:** 2026-10-30 (uniqueness set to EMAIL_PHONE)
- **What:** 2026-10-31 live: `POST /v1/leads` with unique e-mail and phone (`has-duplicates` false): name only 200; e-mail only, phone only, both 400 `{"code":"000000","errorDetails":[]}`. UI lead/contact creates fail alike; company create and QA pass. Needs the Kylas backend log / staging config; a 400 is no longer retried (ADR 0014).
- **2026-11-25 (sandbox #240, `leads.spec:141`):** `POST /v1/leads/` 400 `000000` "Unexpected error occurred!!", no field errors; passed on retry. Same signature, Kylas side.

### KI-59 — Unverified siblings of the 2026-11-02 sandbox fixes
- **Status:** open, watch · **Since:** 2026-11-02
- **What:** Notes-panel clicks in Contacts/Companies/Deals do not wait for the entity header; other modules keep their own react-select pickers. **2026-11-16 (staging, 4 workers):** lead page size/sort/view are shared per-user state: L68 switched admin to Kanban while L65 (`leads.spec.ts:1409`) was sorting; no `.rt-tr` rows for 60 s. Mitigated 2026-11-18 inside `leads.spec.ts` only (`leadListPreferences.ts` lock, verified live); other lead specs on other shards are not covered. Own-smart-list isolation is impossible (`mark-as-preferred` makes it the user's only preferred list). Detail: [locators-and-timing.md](./known-issues/locators-and-timing.md).

### KI-60 — Staging report-save 500 `01403004` (Lead reports too) and quotation-save timing (2026-11-03)
- **Status:** open · **Since:** 2026-11-03 (sandbox, staging)
- **2026-11-19:** sandbox 44361216176 shard 1 logged 9 such 500s in 18 min; reports.spec:866 Save As failed on the attempt and the retry. Save As now has the same one retry on exactly 500 + `01403004`, after a name check (ADR 0017); an unavailable check fails by name.
- **What:** `POST /v3/reports` 500 `01403004` hit Save As and a Lead report ("Meeting-only" is stale); both now fail at once with status/code (the one existing create retry stays). Product control stays disabled if `GET /v1/deals/{id}` fails (now a labelled fast failure). 400 "Connection prematurely closed BEFORE response" on a quotation save is KI-49, not retried. `quotations.rbac` edit-shared "Save toast not visible": hardened, cause unconfirmed, needs a trace.
- **2026-11-25 (sandbox #240):** `POST /v3/reports` 500 seen again in the run's background errors; Kylas side, no code change.

---

## B. Infrastructure and CI

### KI-81 — CI started on a short inherited session; the 001002 recovery unlinked a fresh state (qa 47025408944, stage 47025905352, 2026-12-03)
- **Status:** fixed in code ([ADR 0022](./adr/0022-ci-session-window-renew-guard-and-state-replace.md)), **not yet run in CI** (state replace: hardened, unproven) · **Since:** 2026-12-03
- **What:** a login in a live session returns the same token: both runs adopted one a local run left 11 h earlier (72-82 min left). The app's refresh answered `001002` ~12 min before its end; the recovery unlinked a state saved 1.7 s earlier by another worker, then `Session for re-auth <role> is not whole`. Back-to-back runs do the same. Detail: [session-expiry-and-auth.md](./known-issues/session-expiry-and-auth.md).
- **Fix:** `renew-session` in qa and stage, 480 min (sandbox too); opt-in `SESSION_ENFORCE_WINDOW=1` on qa/stage/sandbox shard and formFields steps; a rejected state is replaced by a login, never unlinked.
- **Deliberate gaps:** `main.yml`, `prod.yml`, Jenkins: no renewal (production-account logout: different risk; none on record; Jenkins owns them). `dev.yml` runs on QA with no group: a qa start logs the account out (its `renew-session` job, at the start), so a dev smoke running then (~15 min) can fail with `001002`. **Rule:** re-run it (a laptop or Jenkins run too).
- **Next check:** first qa/stage runs: `renew-session` "OK"/"renewed", shards "ends at ... (>= 4 h)", no lone "Storage state cleared", any "replaced-same-token". Unverified: restricted logout.

### KI-79 — Sandbox selective targets assumed one shard (run 45942780971, 2026-11-27)
- **Status:** open (fix applied, one real sandbox run still to confirm) · **Since:** 2026-11-27
- **What:** detect-tests.sh picked 16 specs (~450 tests, tag edits, no core file) and `sandbox.yml` ran them as ONE shard (`--shard=1/1`, only the literal `--grep @regression` goes through `plan-shards.ts`); the job hit the 3 h limit and the rerun, formFields and merge jobs were lost. Now a selective target above `SELECTIVE_ESCALATION_THRESHOLD` (150, `.github/scripts/escalate-selective-target.sh`) escalates to `--grep @regression` with every formFields entity; `check:selective-escalation` covers 450/151 (escalate) and 150/30/smoke/regression (unchanged).
- **Next check:** the first real sandbox run with a >150-test selection (expect the log line "selective target of N tests exceeds 150: escalated ..."). Known side effects: the count includes formFields tests, and the escalated run is `@regression` only, so it can be fewer tests than selected and also covers untouched modules. Selective targets of 150 or fewer still run as one shard.

### KI-40 / KI-41 / KI-42 and the Call Logs re-open note: watch items in [reports-module.md](./known-issues/reports-module.md), [products-and-services.md](./known-issues/products-and-services.md) and [locators-and-timing.md](./known-issues/locators-and-timing.md).

---

## D. Accepted behavior / decisions needed

- **KI-79 — formFields tests tagged `@smoke @prodSafe` but not `@regression`** (18 tests: FF…1 to 3 for company, contact, deal, lead, productsAndServices, task). Status: decision needed · Since: 2026-11-26. A `--grep @regression` run skips them (found via Billing in build #242; the 14 other offenders were tagged). Tagging them changes the formFields matrix in regression selections, so it is decided separately. `check:conventions` rule `missing-regression-tag` allows these 6 files through `MISSING_REGRESSION_ALLOWLIST`; remove the entries when decided.
- **KI-78 — the parser keeps a second leading tag in `TestResult.title`** (`@prodSafe admin: ...`, 41 tests; build #242 showed it in the slowest-tests list). Status: accepted · Since: 2026-11-26. `ReportParser` strips only the first tag because run history keys on the title (see `normalizeTestTitle`); changing it would reset recurring-flaky history for those 41 tests once. The email strips every leading tag for display only. Next: strip in the parser with a one-time history migration, if ever worth it.
- **KI-11, KI-16, KI-21, KI-23, KI-24, KI-25, KI-26, KI-35, KI-44, KI-50, KI-53/54/55** (framework hygiene and one-off watch items) moved verbatim to [known-issues/watch-items.md](./known-issues/watch-items.md) (2026-11-26).
- **KI-30 / KI-31 / KI-32 / KI-33** (accepted behavior and decisions needed: display names, Lead edit fields, Company Website negative test, Quotation report entity on QA only) moved verbatim to [known-issues/watch-items.md](./known-issues/watch-items.md) (2026-11-18), text unchanged, IDs stable.
- **KI-80** (Keyboard shortcuts: six Kylas quirks the tests avoid, B3 B4 B6 B7 B8 B10; open, low) moved verbatim to [known-issues/keyboard-shortcuts.md](./known-issues/keyboard-shortcuts.md) (2026-12-02), text unchanged, ID stable.

## Watch items moved to [known-issues/watch-items.md](./known-issues/watch-items.md) (2026-11-04)

Still open, text unchanged, IDs stable; moved only to keep this file's size under its budget.

| ID | Item | Status |
|---|---|---|
| KI-01 | FFPS5: stable across re-testing, root cause unconfirmed | inconclusive (currently stable; original symptom never repro |
| KI-02 | FFRPS8 is a load-dependent flake with no prior record | inconclusive |
| KI-06 | Part of the first sharded qa run's elevated flaky count is not root-caused | unverified |
| KI-07 | `browser.newContext()` CDP Protocol error: one occurrence, cause unconfirmed | inconclusive |
| KI-34 | Field-config reset job and concurrency groups: never run, GitHub behaviours unconfirmed | unverified (implemented 2026-10-06; only |
| KI-36 | Sandbox formFields split never exercised in a real CI run | unverified (implemented 2026-10-07) |
| KI-38 | Sandbox formFields entity selection: never exercised on GitHub | unverified (implemented 2026-10-08) |
| KI-37 | Install-step bound and incomplete-run handling: unproven by a real run's logs | partly confirmed (implemented 2026-10-08 |
| KI-12 | Sequenced formFields-after-core is not yet proven by a real run | unverified |
| KI-13 | `globalSetup` product-reference-data HTTP 400 on staging | unverified |
| KI-14 | Jenkins changes not confirmed by a real execution | unverified |
| KI-45 | Host suspend stretches Jenkins timeouts (main #13 sat 3,773 min on a 24 h limit) | fix applied 2026-10-28 (sleep masked by  |
| KI-46 | GitHub cannot see Jenkins runs | open (procedural only) |
| KI-47 | Sharded Jenkins: two core lanes at once still unproven | partly confirmed (live 2026-10-28) |
| KI-15 | Real GitHub Jobs API response shape for the "CI Job Stats" card | unverified |
| KI-18 | Unmeasured reporting pipeline gaps | open |
| KI-19 | The escalated sandbox run's formFields track ignores `--grep @regression` | open |
