# Backend Call Audit — what every call does on 429, 5xx and timeout

> **Purpose:** One table of every place the framework talks to the Kylas backend (or waits on it) and what it does today on HTTP 429, 5xx and no answer; the baseline the load-resilience work ([ADR 0030](./adr/0030-transient-retry-policy-and-load-shaping.md)) changed.
> **Read when:** You add or change anything that sends a request, waits for a response, or retries; or a run shows 429/5xx/slow-call pressure and you need to know which layer absorbed it.
> **Size budget:** 12k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ 6f13e59

Read from the code at `6f13e59` (2026-12-09). "Before" is the state the audit found; "After" is in [ADR 0030](./adr/0030-transient-retry-policy-and-load-shaping.md). Evidence for "why this matters" is the first sandbox run on `6f13e59`: 429 on the rate-limit page, on `getSmartLists`, `createLead`, `findRules` and `/users/login`; 500 on `GET /v1/meetings/layout/list` and `PUT /v1/meetings/{id}`; all passed on the rerun.

## A. Direct API calls (Node side, no browser)

| # | Where | Before: 429 | Before: 5xx | Before: no answer / timeout | Gap |
|---|---|---|---|---|---|
| A1 | `ApiClient.send` (`src/utils/apiClient.ts`): `LeadApi`, `MeetingApi`, `QuotationApi`, `ShareRuleApi`, `ReportApi`, `RecordRightsApi`, `BillingApi` | returned as the result; the caller throws `HTTP 429` | returned; the caller throws `HTTP 500` | GET/PUT/DELETE: one repeat at once, only for `socket hang up`/`ECONNRESET`/`ETIMEDOUT`; POST never; default 30 s request timeout | no backoff, no `Retry-After`, no 429/5xx retry for reads, nothing counted. The `getSmartLists`, `findRules`, `createLead`, `PUT /meetings/{id}` failures of the sandbox run were all absorbed here with zero attempts |
| A2 | `ShortcutsApi.send` (ADR 0024) | retried: 2/6/15/22/28 s, 75 s per test, `Retry-After` NOT read | returned | as A1 | only the shortcuts stage is covered; stays as it is (the policy is switched off for it so the two never stack) |
| A3 | `createLead` (`LeadApi`) / UI create classifiers (`LeadsPage:1202`, `ContactsPage:799`, `CompaniesPage:831`, `DealsPage:1458`) | classified transient; retried after a `has-duplicates` check (ADR 0017) | same | no response: retried only after the check | the API `createLead` had no check-and-retry, only the UI path did |
| A4 | `createMeetingOnLead` | not retried | not retried | not retried | retried only for `422 / 01503001` (ADR 0014 amendment) |
| A5 | `pollRecordActions` (`recordActionsApi.ts`) | polls on, slower interval, one log line | polls on (status != 200 is "not yet") | `fetch` timeout throws | OK; its counts were not recorded |
| A6 | `waitForRecordSearchable` | first throw from the search ends the poll with the real error | same | same | one transient answer (429/5xx) inside the search failed the test |
| A7 | `readLiveCounts` (Billing) | stops at the first 429/5xx, remaining counts null | same | `null` | deliberate: better a partial reading than hammering |
| A8 | `getMe` in `userDisplayName.ts` | throws | throws | `AbortSignal.timeout` throws | one call per role per run; no retry |

## B. Login and session (`src/auth/`)

| # | Where | Before: 429 | Before: 5xx | Before: no answer | Gap |
|---|---|---|---|---|---|
| B1 | `AuthManager.loginHeadless` (`PUT /users/login`, under `withLoginSlot`, 2 slots per machine) | retried at once, no pause, 3 attempts | same | retried at once | **429 retried with NO pause and no `Retry-After`**: three attempts inside one second all hit the same limiter window. `000004` "Database error" pauses 5 s then 10 s (ADR 0017) |
| B2 | `tokenAcceptedByApi` (`sessionCheck.ts`) | retried: 2 s then 4 s, 3 attempts | same | retried at once | linear, no jitter, no `Retry-After` |
| B3 | `loginViaApi` (`sessionRenewal.ts`, renew job) | retried: 5 s then 10 s | same | retried at once | no jitter, no `Retry-After` |
| B4 | `globalSetup`: `withTransientRetry` (reference data, product fixture POSTs), capacity gate, browser login | 3 attempts, 5 s then 10 s, matched by message text `HTTP (429|5xx)` | same | not matched | **the product-fixture POST is retried on 5xx with no check** (ADR 0017 says a create is repeated only after a check); `createFixtureRecovering` checks only for `001002` |
| B5 | `reauthenticatePage` | uses B1 | uses B1 | uses B1 | none new |

## C. UI waits (`src/core/BasePage.ts` and page objects)

| # | Where | Before: 429 (page or response) | Before: 5xx / failed read | Before: no answer | Gap |
|---|---|---|---|---|---|
| C1 | `withRateLimitRecovery`, `recoverIfRateLimitPage`, `tryRecoverFromRateLimit` | clicks the app's Refresh (or reloads) once and re-runs at once | n/a ("Something is broken": fails by name, ADR 0017 B4) | n/a | **one attempt, zero wait**: Refresh into the same limiter window shows the same page; no budget, nothing counted unless it failed |
| C2 | `waitForRendered` (every `click`/`fill`) | fails fast on the 429 page (names it) | fails after 15 s grace when a page read failed (`recentFailedRead`) | `TimeoutError` text only | the final timeout message names no unanswered or failed call; fixed 5 s slices, no latency awareness |
| C3 | `waitForEntityListPage` (list racer) | recovers once from the 429 page | n/a | one reload | as C1 |
| C4 | `waitForEntityDetailPage` (`?id=` and `/details/` pages) | n/a | n/a | 15 s response wait, one reload, then the caller's 120 s wait | the 120 s waits on `?id=` pages end as "not visible" with `describePageStall` only in `waitForDetailElement` |
| C5 | `waitForDetailElement` | n/a | one reload on a transport failure | `describePageStall` in the error | the only waiter that names unanswered/failed calls |
| C6 | `fetchAuthenticatedApiData` (in-page `fetch`) | returns null | returns null | returns null | callers read null as "no data"; no retry |
| C7 | `postAuthenticatedApiData` (`ReportsPage`) | retried: 1 s then 2 s, 3 attempts | same | same | OK shape; linear, no jitter, not counted |
| C8 | Notes/Reports tab blocks (`NotesPage`, `ReportsPage`) | tab shows 0 elements while its read answered 429/5xx or never answered | | | assertions read "0 elements"; the failing call is not named |
| C9 | Response listener (`fixtures/index.ts`) | counted as `api-429` | **not counted** | slow calls **not counted** | only page-observed 429 reached the email; API-client calls were invisible |

## D. What was not counted anywhere

Calls made by `ApiClient`, login, session check, renewal and `globalSetup` were not in the email's Load Signals except `withTransientRetry` ("Setup retry"). 5xx and slow answers were never counted at any layer.

## E. Policy this audit leads to (summary; the decision is the ADR)

Retry (bounded, backoff with jitter, `Retry-After` honoured, counted): transport errors, 429, 500/502/503/504 on reads, idempotent writes (PUT/DELETE) and login; 429 on creates only after the ADR 0017 check. Never: any other 4xx, any assertion, a create that a check shows was written, a create with no check on 5xx or a reset.
