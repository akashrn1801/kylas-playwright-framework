# Products & Services — Resolved History and Durable Quirks

> **Purpose:** Durable facts, deliberate deviations and resolved incidents for the Products & Services (P&S) module.
> **Read when:** touching `ProductsAndServicesPage.ts`, P&S fixtures, product-row pickers on Deals/Quotations, or the Units / description / date-picker helpers.
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-08 @ ae57787

Open P&S items (JWT lifetime, `assertQuotationInList()` false-positive, duplicated date pickers) are tracked in [KNOWN_ISSUES_ACTIVE.md](../KNOWN_ISSUES_ACTIVE.md) (KI-16, KI-23, KI-24). Module-agnostic rules are in [PATTERNS.md](../PATTERNS.md).

## Deliberate deviations from the standard module pattern

Do not "normalize" these back to the standard shape.

1. **Lives under Settings, not Sales.** Routes are `/setup/products-services/list`, `/create`, `/edit/{id}` — not `/sales/...`. It still uses the standard `adminPage`/`restrictedPage` fixtures and page-object conventions.
2. **No detail page.** `edit/{id}` is the only per-record page (view and edit). A `waitForEntityDetailPage()`-style helper is a category error here; row-click navigates straight to edit and there is no edit icon.
3. **Fresh-per-run fixtures.** Three products (`adminActive`, `restrictedActive`, `inactive`; see `generateProductFixtureDefinitions()` in `productsAndServicesFactory.ts`) are created unconditionally every run (realistic name + run-unique suffix + `[QA-Auto]` tag) and referenced by id from `src/data/productFixtures/<env>.json`, overwritten each run. They are shared by all tests *within* a run, never per test, and never deleted, so the shared product picker grows permanently (accepted tradeoff). No product beyond these three may be created per run. Creation is skipped when the invocation cannot reach a P&S spec (`src/auth/productFixtureNeed.ts`).
4. **RBAC denial shape differs.** A restricted user editing an admin-owned product gets HTTP 403 with body field `code: "00902001"` (not the `029003`/422 shape other modules use). See the `errorFilters.ts` incident below.
5. **Product-row search is the same component as Quotations'.** Deal and Quotation product rows share one react-select (`is-invalid__*` classes, `products.{row}.id`, live search, inactive products excluded); reuse `BasePage.addProductRowAndSearchByName()` rather than a Deal-specific variant. `DealsPage.addProductRow()` only picks randomly because it never needs the typing path.
6. **Product name uniqueness is enforced inline**, as-you-type/on-blur (`GET /products/has-duplicates?...`), not at save; `assertDuplicateNameFieldError()` asserts the live field state.
7. **Unit multi-select** needs `ArrowDown` after focus to open ("press Down to open" is async), and every workflow picks exactly one option.
8. **Custom-field id suffix style is `plain`** (`_input_cf<Name>`), not the legacy `customFieldValues.cf<Name>` — pass `suffixStyle: 'plain'`; a wrong style silently no-ops.

## Incidents

### QA front end drops custom-field values typed in the first ~0.5 s of the product form — 2026-10-28 (KI-50)
- **Symptom:** from about 14:10 UTC on 2026-10-28 (QA bundle `index.c10e3ae0cc27b96b`, first seen with an HTTP 503 on the bundle), P&S create/edit saves came back HTTP 200 with a custom-field value missing. `productWriteShape.ts` reported the write as FLAT. Jenkins QA rerun `02fc52e` (15:10-16:02 UTC): FLAT when the value was typed 0.25-0.46 s after the form opened, NESTED at 0.43-0.77 s; build 2 (`44a20dd`, 13:10-14:14 UTC, older bundles) was all NESTED.
- **Root cause (live, QA):** for about 0.5-0.9 s after the inputs render, the form component's `customFields` prop is an empty array; nothing in the DOM or network marks when it fills (11 items on QA). A value typed while it is empty is sent at the TOP LEVEL (`cfFormFieldLimitText`, `customFieldValues: {}`); the backend answers 200 and drops it. Edit form, fresh product each time: `customFields`=0 at fill gave 4 of 4 FLAT, waiting until it was above 0 (~750 ms) gave 4 of 4 NESTED. Create form: waiting also 4 of 4 NESTED. Not the cause: limits, field type, layout response, bundle hash. `networkidle` also worked in probes, but only because third-party widget traffic outlasts the 0.8 s.
- **Fix (test side, `9e60850`):** `ProductsAndServicesPage.waitForFormFieldDefinitions()`, bounded by `config.timeouts.expect`, walks React's fiber tree from the Name input to an ancestor whose `customFields` prop is a non-empty array; called at the end of `goToCreateProductForm()` and in both branches of `openProductForEdit()`. Brittle by design (reads `__reactFiber$` and the prop name). On timeout it warns and continues; since the follow-up change, a missing fiber key also logs a WARNING (readiness wait could not run).
- **Interim evidence (not a complete run):** `/home/akash/kylas-notes/ps-formfields-2026-10-29/NOTES.md`: UI+RBAC field-limits pair on QA, 47 passed, 0 failed, 2 interrupted, 21 not run when stopped by hand; every P&S custom-field save NESTED; wait 500-900 ms. One timeout, FFRPS24 (restricted user, read-only reopen of the edit form), cause unexplained. One earlier probe saw the prop stay empty on a create form for 12 s while the fill was still NESTED, so the prop is probably not the whole mechanism; the signal is stronger for edit than create.
- **Open:** the app-side silent drop (200, value discarded) is to be reported to Kylas; whether it is the same symptom as KI-01 (FFPS5) is unconfirmed. Verification on QA will come from the `qa.yml` run during promotion.
- **Revert:** remove the `waitForFormFieldDefinitions()` calls.
- **Commit:** `9e60850` (wait); the WARNING tweak is pending.

### CKEditor 5 description must be set through its data model — 2026-08
- **Symptom:** description typed via `.fill()`/`.type()` was absent from the saved payload.
- **Root cause:** CKEditor 5 keeps a virtual data model separate from the DOM; plain input only mutates the rendered DOM. The API also wraps saved content in a `<div>`, not `<p>`.
- **Fix:** `setDescriptionViaCkEditor()` calls `.ckeditorInstance.setData(text)` on the live `.ck-editor__editable` node; assertions allow the `<div>` wrapper.
- **Revert:** n/a — additive helper in `ProductsAndServicesPage.ts`.
- **Commit:** `0c5d3bf`

### `adminActive` fixture corrupted by the Units multi-select — 2026-08-10 (CRITICAL)
- **Symptom:** the permanent `adminActive` product lost/changed its unit; later tests timed out selecting a unit.
- **Root cause:** `selectFromReactSelect()` had no clear-existing-chip step. Harmless for single-select; for a multi-select a new pick only adds, and an already-selected option is excluded from the menu, so a second call targeting it finds nothing.
- **Fix:** bounded chip-clear-first logic; live fixture restored via an approved read-modify-write PUT and re-verified by GET diff.
- **Revert:** drop the chip-clear block in `selectFromReactSelect()` (not advised — corrupts shared fixtures).
- **Commit:** `0c5d3bf`

### `Distribute Equally` modal blocks Deal Save after adding a product — 2026-08-10
- **Symptom:** Deal edit + new product row: Save fired zero requests; initially concluded "unfixable app bug" from headless evidence.
- **Root cause:** a real feature — a body-level portal modal (`.installments-modal.distribute-modal`, NOT inside `#editEntityModal`) must be resolved before Save's handler does anything. Lesson: never conclude "app bug" from headless evidence alone; verify live, headed, first.
- **Fix:** `DealsPage.handleDistributeUnallocatedAmountIfPresent()` drives it automatically.
- **Revert:** remove the call from `DealsPage.updateDeal()`; PS10/PS11 and Deal edit+product tests then fail.
- **Commit:** `0c5d3bf`

### RBAC 403 / `00902001` never matched the expected-RBAC filter — 2026-08-11
- **Symptom:** P&S RBAC denials surfaced as unexpected background errors.
- **Root cause:** `RBAC_EXPECTED_STATUS_CODES`/`RBAC_EXPECTED_ERROR_CODES` in `src/error-collector/errorFilters.ts` were declared and exported but never read; `isExpectedRbacError()` hardcoded `'422'`/`'029003'`, and the raw error code was never captured (only the message).
- **Fix:** `src/fixtures/index.ts` captures `json?.errorCode || json?.code` into `apiErrorCode`, threaded through `MiscError` to `isExpectedRbacError(message, apiErrorMessage, statusCode, apiErrorCode)`, which now checks the two arrays first; text-pattern matching kept as fallback for `029003`.
- **Revert:** revert the `apiErrorCode` threading and restore inline checks.
- **Commit:** `0c5d3bf`

### Date-picker "element detached from the DOM" race on Deal edit — 2026-08
- **Symptom:** `BasePage.selectDateCustomField()`'s final day-cell click failed in roughly half of Deal create+edit cycles, always on edit's first calendar interaction.
- **Root cause:** only partly established. "Previous calendar still closing" was disproven (all date-picker widgets stay mounted, CSS-hidden). Leading, unconfirmed theory: `fillEditForm()`'s rapid fills leave a React re-render lagging as the first click fires. A 3-attempt reopen-and-retry had 0% retry success (recovery came from the typing fallback).
- **Fix:** simplified to one attempt then the typing fallback; verified 24/24 across two batches. The logged warning is expected, self-healing behavior. Shared by all modules with date custom fields.
- **Revert:** restore the retry loop in `selectDateCustomField()` (no benefit measured).
- **Commit:** `unknown — see git log -S'selectDateCustomField'`

### `clearAllProducts()` threw "chips still present" — 2026-08-22
- **Symptom:** `clearAllProducts()` failed with chips still present after the loop reported done.
- **Root cause:** async-hydration race — the Requirement section's product data had not finished hydrating, so the inner loop legitimately read zero before chips reappeared.
- **Fix:** bounded 4-round outer settle loop confirming the zero state holds (stability-window idiom, [PATTERNS.md](../PATTERNS.md)); a pre-existing `waitForTimeout(150)` removed in the same pass.
- **Revert:** remove the outer loop in `clearAllProducts()`.
- **Commit:** `0c5d3bf`

### `searchAndSelectByName()` searched only the first word — 2026-08-23
- **Symptom:** product lookup returned 50 alphabetical results with the target absent.
- **Root cause:** the search term was the first word only; every P&S fixture starts with the shared `[QA-Auto]` prefix, so the term could not discriminate. A second confirmed case where "index lag" was the wrong first guess.
- **Fix:** search with the full name (matches `addProductRowAndSearchByName()`); one caller.
- **Revert:** restore the first-word token in `BasePage.searchAndSelectByName()`.
- **Commit:** `unknown — see git log -S'searchAndSelectByName'`

### PS6 "browser closed" timeout collision — 2026-09-30
- **Symptom:** PS6 failed identically twice with `page.reload: Target page, context or browser has been closed`.
- **Root cause:** it was the only test in its file without `test.setTimeout(480000)`, so CI's 120000ms default undercut `waitForEntityListPage()`'s own summed internal waits; the outer timeout tore down the context mid-recovery. Not caused by concurrent job count (jobs run on isolated VMs).
- **Fix:** added the missing `test.setTimeout`; `BasePage.waitForEntityListPage()` made deadline-aware (see [locators-and-timing.md](./locators-and-timing.md)).
- **Revert:** n/a — the timeout line is the fix; deadline logic is in `BasePage.ts`.
- **Commit:** `unknown — see git log -S'waitForEntityListPage'`

## Resolved one-liners (2026-08-10 consolidated list)

- Item 1: `adminActive` corruption — fixed (above). Item 2: date-picker detachment — fixed (above).
- `assertForbiddenOnRestrictedEdit()` 403/`00902001` handling, PS10/PS11 Distribute Equally fix and Batch 7's 12/12 regression are all closed.
- `npm run test:<module> -- <args>` appends args to the last `&&` command — a standing gotcha, documented in [CONTRIBUTING_TESTS.md](../CONTRIBUTING_TESTS.md).

### WATCH — P&S RBAC :161 HTTP 400 "Sum of all payment amounts must equal the deal's actual value" (was KI-41) — 2026-10-08
- **Status:** low priority; hardened 2026-10-09, cause not confirmed. Not reproduced in qa 37897275025 or stage 37897319452; revisit if it fails again. Not recorded as fixed.
- **Seen once:** qa 37733648349 shard 5/5, code `01001091`, `PUT deals/435611`; passed on retry; no stage occurrence.
- **Evidence (CONFIRMED, log):** the failing attempt has no "Unallocated amount banner present" line and the next step ran 3.05 s after the product pick (the flat 3 s banner wait); the passing attempt distributed the amount. Local QA 5/5 passed (banner ~25 ms), so late vs absent in CI is unknown.
- **Change:** `handleDistributeUnallocatedAmountIfPresent()` waits `config.timeouts.expect` when the form has installments, warns if no banner came.
- **Related, fixed:** stage `productsAndServices.rbac.spec.ts:188` ("Invalid deal" 3 times; random deal "SHR…-Deal" from another test) now creates its own deal (3/3 local QA; stage not run).

### WATCH — Product-fixture creation skipped when a spec filter has a `:LINE` suffix (was KI-42) — 2026-10-09
- **Status:** low priority; real but only affects local runs (CI never uses a line filter, so qa 37897275025 / stage 37897319452 could not show it). Not fixed.
- **Evidence:** `npx playwright test tests/rbac/productsAndServices.rbac.spec.ts:161` logged "Product fixtures: SKIPPED — file filters [...:161] match none of 16 fixture-needing specs", so the test failed with "no fixture file found"; the same spec with `-g` created the fixtures.
- **If it matters:** strip `:LINE` from file filters in `src/auth/productFixtureNeed.ts`. Workaround: use `-g` or run the whole file.

### WATCH — PUT /products/{id} returns HTTP 500 `00903002` on prod — 2026-10-21
- **Status:** backend response, test must keep failing; classifier entry `products-put-500-00903002` (label only, KI number pending).
- **Evidence:** main run 39534804354 (kylas-prod): `PUT /products/{id}` -> 500 `00903002` "Something went wrong" for 512133, 512136, 512140, 512141 and 512152 to 512170 (shards 2, 4 and the P&S formFields job); `GET /products/has-duplicates?fieldName=hsnSacCode&id=512133` also 500. The same edits passed on staging. Run 123 (7 Oct) product failures were a different cause (`cfTextField` 3 - 6 limit), not this code.
- **Message:** a failed save now reads `Backend rejected the save: PUT /v1/products/{id} -> 500 00903002` before the form text (`BasePage.assertNoFormErrors`, `src/utils/failedWriteTracker.ts`).

## Open item moved verbatim from the active list (2026-12-08)

Still OPEN; ID unchanged. Closing it: move a ≤15-line summary under it and delete the pointer in `KNOWN_ISSUES_ACTIVE.md`.

### KI-66 — Deal edit: Actual Total not recalculated after a product attach; 3 tests re-enabled with a runtime verdict (2026-11-18)
- **Status:** open; PS14, PS11 and D51 re-enabled 2026-11-19 (stuck attach = expected failure with the KI-66 annotation, anything else red); app edit-form race, not reported to Kylas · **Since:** 2026-10-09 (QA), 2026-11-16, 2026-11-18
- **Tests:** PS14 / PS11 (`:161`) and D51 (`deals.spec.ts`): attach the admin-owned product on a deal during edit, Distribute Equally -> "Yes, Proceed" -> Save. Kept: `DealsPage.updateDealAttachingProduct` (runtime verdict) and the `updateDeal` guard. At risk, same race: "admin should distribute unallocated amount equally after adding a product…".
- **Issue:** when the cached layout and the deal GET land together, `formFieldIndex` is never built, so `isActualValueFieldPresent` is false: Actual Total and the banner do not update, Save -> 400 `01001091`. 4/4 stuck runs never saw `layoutLoading=true`; not reproduced manually.

### KI-65 — `productFixtureNeed` skips product fixtures when a file filter carries a `:line` suffix (2026-11-16)
- **Status:** open, not fixed (workaround below) · **Since:** found 2026-11-16 reproducing sandbox run 42064754304
- **What:** `npx playwright test ...productsAndServices.spec.ts:264` logs `Product fixtures: SKIPPED — file filters [...:264 ...] match none of 16 fixture-needing specs` and the tests fail `getProductFixture: no fixture file found for ENV=staging` (`extractFileFilters` keeps the suffix: the unsafe "wrong skip" direction). **Next:** strip a trailing `:\d+` (and `:\d+:\d+`) in `extractFileFilters` + a unit-check case. Workaround: file path + `--grep`.
