# ADR 0016 — First-attempt hardening: measure first, real ready signals, no hidden retries

> **Purpose:** Records the decisions of the 2026-11 framework-hardening work (batches B0–B8) so each batch adds to one place; extends [ADR 0014](0014-definitive-errors-and-ready-signals.md) without changing it.
> **Read when:** Changing waits, retries, login/session handling or the measurement settings listed below.
> **Size budget:** 12k chars (hard cap 60k)
> **Last verified:** 2026-12-07 @ 6f01da4

## Status
Proposed — 2026-11-04. B0 (measurement) and S1/S2 are in the code; S3 and the later batches are listed in "Planned" and not implemented. Nothing here is proven under the 10-worker sandbox load yet.

## Decisions (B0)
- **A test that passes on retry or on the rerun shard is a framework/test problem** until a network log proves a backend error on the exact request; even then the load is reduced, the failure is not hidden.
- **`RETRY_COUNT=0` is honoured** (`config/config.ts`). Before, `|| 1` turned 0 into 1, so a first-attempt baseline could not be measured. Unset or invalid still gives 1; CI never sets 0, so CI behaviour is unchanged.
- **Waits name themselves.** A response-wait timeout in `armResponseWaitWithRecovery` now says what it awaited, how long it waited and the limit; `waitForListReady` logs which signal ended the wait (`list response`, `list table visible`, `rate-limit page`) and after how many ms. Messages and logs only: no timeout, retry or outcome changed.
- **The staging baseline is the sandbox run** (10 workers, `--retries=0`). QA did not reproduce the failures (37 of 37 first-attempt passes before the local run was stopped), so no local staging or throttle run is made.

## Decisions (S1/S2, 2026-11-04)
- **S1: one session check, in globalSetup only.** Each role's saved state is validated once by `GET /v1/products/layout?view=create` with its bearer token (`tokenAcceptedByApi`; 2xx = usable, 401/403 = not usable, transport/429/5xx retried up to 3 tries per ADR 0014 §1, any other status fails with status and body). Workers no longer open the app to "validate" (the removed `AuthManager.isSessionValid` reported all workers as expired within one second of a fresh login and sent them all to re-login). A real expiry still works: a 401 or a `/signIn` redirect clears the state file (`fixtures/index.ts`) and the next `getContextForRole` logs in.
- **S2: login slots.** At most 2 logins at once per machine, across worker processes (`src/auth/loginGate.ts`, atomic mkdir slots, stale after 4 min, wait bounded at 3 min and failing with the holders). It replaces the random 0-3 s sleep before the restricted login in `fixtures/index.ts`. It limits one machine only; cross-job pacing is S3.
- **Login errors are named and 4xx is definitive.** `loginHeadless` and the globalSetup UI login retry only a transport error, 429 or 5xx (3 tries); a 400 such as `{"code":"000004","message":"Database error"}` fails at once with status, code and message. Fewer parallel logins is the fix, not another attempt.
- Proof so far: offline fake API (200, 401, 429-then-200, 500-then-200, 429 x3, 400); 6 processes never held more than 2 slots; QA `--repeat-each=3 --workers=3` 18 of 18 first attempt. Not yet measured: 10-worker staging.

## Decisions (B1: waitForRendered / waitForListReady, 2026-11-04)
- **Only a timeout is retried inside `waitForRendered`.** A strict-mode violation or a closed page is rethrown at once (it used to spin until the budget ran out).
- **A failed read counts only while it is the latest answer for its path.** `failedWriteTracker` keeps one entry per normalized read path; a later 2xx/3xx for the same path clears it. A slow but healthy page with an earlier 429 that was re-read successfully no longer fails after 15 s. The message now says "failed and has not been answered successfully since", not "waiting longer cannot help".
- **The error screen is scoped.** Fail-fast per 5 s slice for the app-wide fallback (`.app-error` / `.something-is-broken`) and the rate-limit page. The same message inside one card (`span.error-msg`) is only named when the wait has run out, so one broken unrelated widget cannot fail a control that lives elsewhere. A plain timeout now says "not rendered within N s" (was "Timeout 1979ms", the last slice).
- **`waitForListReady` has no 5 s floor.** A step waits for the budget really left (1 ms is the smallest bound, as 0 would mean forever); an already spent budget fails by name. The losing racers still run to their own bound: Playwright has no cancel for `waitFor`/`waitForResponse`, they only hold timers.
- Proof: stub-page scenarios behave as above; QA `--repeat-each=3 --workers=3` list navigation across RBAC specs 15 of 15 first attempt. Six failures in a companies+contacts run failed the same without B1 (stalled QA deal index, KI-61). Not yet proven: `companies.spec.ts:248`, `contacts.spec.ts:244`, `:59`.

## Decisions (CO12, session expiry, B2, B3; 2026-11-05, evidence in [ADR 0025](0025-hardening-evidence-2026-11.md) (CO12, session expiry) and [ADR 0026](0026-hardening-evidence-2026-11-b2-b3.md) (B2, B3))
- **CO12 (company quotation card):** the test verifies the card in place after awaiting its armed refresh response, not by re-opening the company by URL (the app threw an uncaught `TypeError` in `QuotationApprovalStateFieldValue` on a fresh page; not reported to Kylas, not worked around by reload or retry). `pageErrorTracker` + `expectVisibleFailingOnPageError` end a wait 2 s after an uncaught page error when the element is still missing.
- **Session expiry:** the refresh buffer comes from the token's own lifetime (`src/auth/sessionLifetime.ts`: 10 + 8 + 2 min, capped at half the lifetime); `waitForEntityListPage` and `waitForRendered` race a sign-out signal (`armSessionExpirySignal`) and recover once per call; formFields `afterAll` hooks get their context from `AuthManager.getContextWithUsableSession('admin')` inside the try. Limit: a page already on /signIn when the wait starts is not covered.
- **B2:** the form-field lock wait fails naming holder, pid and heartbeat age (default budget 600 s unchanged); lock scope needed no change; `click()` keeps its legs (stacking bounded by the sign-out racer and `actionTimeout`, CI 60 s, KI-63).
- **B3:** `BasePage.saveAndAwait` arms a strict response wait before the click; task create has one strict `POST /v1/tasks` wait and `captureIdFromResponse` ignores `/search` and 4xx/5xx; call-log create arms `POST /v1/call-logs`; the quotation deal picker and the lead duplicate-email test wait on the real request; Reports `postAuthenticatedApiData` retries only transport/429/5xx (3 attempts). Not changed (KI-64): `assertNoFormErrors`'s 1.5 s grace and per-module sleeps (B6).

## Planned (decided in the plan, not yet implemented; each moves to Decisions when done)
- S3 staggered formFields/core job starts (workflow change; the diff is shown to the owner first).
- New retries only for reads/idempotent calls and only per ADR 0014 §1 (transport, 429, 5xx; never 400); the three existing create retries stay.
- Sleeps replaced by the app's own signal per module (B6); wider `saveAndAwait` use.
