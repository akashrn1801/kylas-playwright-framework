# ADR 0030 — One transient-retry policy, environment-pressure counts and load shaping

> **Purpose:** Records what the framework repeats against the Kylas backend and what it never repeats, how pressure is counted and shown, and how load is shaped (stagger, duration weights, call cap). Extends [ADR 0014](0014-definitive-errors-and-ready-signals.md) §1 and [ADR 0017](0017-check-before-retry-no-double-submit.md); sits beside [ADR 0024](0024-shortcuts-bounded-429-recovery-exception-to-no-retries.md).
> **Read when:** You add or change a retry, a backoff, a wait on the backend, a call that creates something, the pressure figures in the email, or the shard stagger or planner weights.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-10 @ b59b763

## Status
Accepted — 2026-12-09 (owner brief: survive heavy load on staging). In the code; proved offline (`npm run check:transient-retry`, `check:pressure`, `check:ui-resilience`, `check:shard-plan`). **Not yet proved on staging**: the three full-regression runs are the proof ([docs/BACKEND_CALL_AUDIT.md](../BACKEND_CALL_AUDIT.md) lists the "before").

## Context
The first sandbox run on `6f13e59` failed with 429 (the rate-limit page, `getSmartLists`, `createLead`, `findRules`, `/users/login`), 500 (`GET /v1/meetings/layout/list`, `PUT /v1/meetings/{id}`) and blocks with 0 elements; all passed on the rerun and Phase B code was not on those paths. The audit found seven private retry loops (waits none, 2 s x n, 5 s x n, 1 s x n), none reading `Retry-After`, none with jitter, the API client retrying nothing, the login retrying a 429 with no pause, and no 5xx or slow call counted anywhere.

## Decision
**One policy** (`src/utils/transientPolicy.ts`, pure; wired by `src/utils/pressure.ts`):

| Call | Repeated on | Never |
|---|---|---|
| read: GET, POST to a search/lookup/`fetch` path | no answer (reset, timeout), 429, 500, 502, 503, 504 | any other 4xx |
| write: PUT, DELETE | same | any other 4xx |
| login | same, plus the exact `400 000004` "Database error" (>= 5 s, 10 s, ADR 0017) | any other 400 |
| create: any other POST | 429, and a 5xx or reset only after a CHECK says nothing was written (ADR 0017); an inconclusive check repeats on 429 only | no check, or the check says it was written |

Never repeated, whatever the call: an assertion, a data error, a disposed context (only real transport errors count). **Budgets:** 4 attempts per call; backoff 1 s x 2^n with equal jitter, capped 15 s; `Retry-After` wins (+ up to 0.5 s jitter, capped 30 s); 100 s of waiting per test (60 s until 2026-12-09, 90 s until the ladder's seventh rung on 2026-12-10); no wait that leaves under 20 s of the test; 300 repeats per process. The last answer is returned as it is and the error names the attempts and seconds waited, so exhaustion fails loudly, never guesses.
**Where:** `ApiClient.send` (all API helpers), `createLead` (check: `has-duplicates`), headless login, session check, renewal, globalSetup (`withTransientRetry`; the product-fixture POST now repeats a 5xx only when the lookup by its unique name shows it was not written: before it repeated with no check). `ShortcutsApi` keeps its own budget (ADR 0024); the shared policy is switched off there so the two never stack.
**429 ladder (every call, 2026-12-10):** a 429 without Retry-After is repeated up to 8 attempts on the ladder 3, 5, 8, 12, 15, 15, 15 s (+-15%, 73 s in all, at most 84 s), for the API (`ApiClient`, `createLead` keeps its has-duplicates check: a 429 is not processed, a written create is never repeated) and the page alike (`RATE_LIMIT_LADDER_MS`); other transient answers keep 4 attempts and the table; a caller's `maxAttempts` still wins; Retry-After wins over the ladder. Why 73 s: the limiter window is a fixed 60 s; run #273 (shard 3) had the API ladder give up at 57 s waited while the window lasted about 62 s, and the page ladder recover on its last refresh. The per-test wait budget is 100 s so one complete ladder plus about 16 s of other repeats fits.
**UI:** the 429 page gets up to 8 refreshes on the same ladder (+-15%) with a 3 s stability check (the page returns a second after a skeleton), counted, then fails naming the refreshes. The ladder is sized from sandbox run #271, shard 2: every Kylas API 429 fell inside one 60.0 s window (11:53:00.354 to 11:54:00.002 UTC) and the former 4 refreshes (22-23 s waited) gave up 24-31 s early on two Leads RBAC logins; one episode, so the ladder is bounded by the per-test budget and the test's own clock, not by that window; `waitForRendered` does this once per wait instead of failing at once. A timeout failure of a wrapped expect/wait appends `[page calls: failed reads ...| unanswered ... | dropped ...]` when the page has any; a healthy page's failure is untouched; no assertion is weakened. The 15 s detail-response bound stretches to at most 30 s from the worker's recent p90 (factor p90/3 s, clamped 1-3; the 3 s is a tuning constant, NOT a measurement). `waitForRecordSearchable` polls on a thrown 429/5xx and names it if it is the last thing seen.
**Also (2026-12-10, run #273):** waits that fixed 15 s cut off while a call was still in flight now extend up to 30 s (`waitWhileCallsInFlight`: Notes panel, never for a call that already failed); a lookup GET's premature-close 400 is the one 400 repeated (ADR 0014 amendment); a wait that starts on a sign-in page recovers the session at once.
**Counting:** every transient answer, repeat, recovery, give-up and slow call (>= 10 s) is a recovery event (`api-retry`, `api-5xx`, `slow-call`, with `layer`, `status`, `waitMs`), merged per shard; the email's "Environment pressure" card shows them per layer (API, login, setup, page) and per shard; Sentry 429s are named apart. The Load Signals "Setup retry" column includes the policy's setup and login repeats.
**Load shaping:** a non-wrapping login stagger (20 s x (shard id - 1), at most 180 s) in all four sharded workflows (KI-93); the planner packs by measured seconds from the file-duration config <!-- ref-ok --> when it exists (`npm run generate:file-durations -- <results.json>...`; unmeasured files weigh tests x the median; shard COUNT unchanged, ADR 0003); a per-worker cap of 4 API calls in flight (`API_MAX_CONCURRENT`).

## Consequences
Good: a rate-limited or briefly failing read no longer fails a test; creates stay single-submit; pressure is visible per layer and shard. Bad: a run can hide pressure inside recoveries, so the card and the `recovered`/`gave up` counts must be read; a test in a long burst can wait up to 60 s before it fails. **Not done / limits:** the call cap is per process (workers are separate processes, there is no cross-process limiter); the file-duration config <!-- ref-ok --> does not exist until a real `results.json` is fed in (count packing meanwhile); the latency constant and the 4/60 s budgets are sized, not measured; `fetchAuthenticatedApiData` (in-page fetch) still returns null on any failure; the Notes/Reports "0 elements" cause is not established, only named when a call failed.

## How to revert
Set `transientPolicyEnabled` to false in `ApiClient` (back to the old send), restore the login loops from history, remove the stagger steps, delete the file-duration config <!-- ref-ok -->.

## Commit(s)
Not yet committed (2026-12-09).
