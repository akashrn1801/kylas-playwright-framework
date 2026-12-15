# ADR 0024 — Shortcuts tests: a bounded recovery from start-up 429s (the one exception to "no retries")

> **Purpose:** Records why the shortcuts tests reload and retry on a start-up 429 although the project forbids retries, and exactly how far the exception reaches.
> **Read when:** You touch `ShortcutsPage.open()/waitReady()`, `ShortcutsApi.send()` or `src/modules/shortcuts/startupRecovery.ts`, or see "recovered from ... 429" in a shortcuts log.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-08 @ ae57787

## Status
Accepted — 2026-12-07 (owner decision). Amended 2026-12-08 (owner decision, see "Amendment 2026-12-08"). Implemented and checked offline; staging run with the amendment pending (KI-83).

## Context
On staging, bursts of HTTP 429 on the app's start-up calls (`users/me`, `users/me/settings`, `users/me/permissions`, `tenants`, `entities/label`) make the app render ForbiddenHome, and `createLead` was rejected with 429 (staging run 2026-12-04, KI-83: KS2b, KS5c, KS9, KS10a, KS10e, KS13a, KS14, KSR2). The feature under test was not at fault. A 429 means the request was rejected, so repeating it is safe.

## Decision
The exception to "no retries" applies ONLY to:
- **Page loads** (`ShortcutsPage`): ForbiddenHome is showing AND at least one start-up call above answered 429 on a Kylas host (exact host match on the app or API host; Sentry, Cloudflare RUM and every other host are ignored) in that load. Then wait, reload, and wait for the app's own ready signal (`waitReady`).
- **API calls** (`ShortcutsApi`): only on HTTP 429.
Any other ForbiddenHome, any other status, any other failure fails at once and unchanged. Nothing outside `src/modules/shortcuts/` (and the E change below) changed; `src/core` is untouched. The waits are a clock poll, never `waitForTimeout`.
**Counting:** every recovery logs `recovered from start-up 429 on ...` (page) or `recovered from HTTP 429 on <call>, attempt N` (API); `grep -c "recovered from"` over a run's output counts them.
*Original limits (2026-12-07), replaced below:* 3 attempts in all, waits 1 s and 2 s (Retry-After capped at 20 s), `createLead` only.

## Amendment 2026-12-08 (owner decision): wait out the burst, within a budget
**Why:** the 3 short attempts were used up inside bursts that lasted 1 to 6 minutes (staging 2026-12-04 and 2026-12-07 runs, KI-83: 5 and 6 page failures after 3 attempts, `createLead` 429 three times), so the retry recovered the short 429s and missed the bursts. **What changed:**
- **Every `ShortcutsApi` call is retried on 429** (create, search, get, global search: one wrapper around `send`), not only `createLead`.
- **Waits:** the `Retry-After` when present, capped at 30 s; otherwise 2, 6, 15, 22, 28 s. At most 5 retries (6 attempts).
- **Budget:** 75 s per test from the test's first 429, shared by its page loads and API calls. No attempt starts if less than 30 s of the test's remaining time would be left after the wait. When a limit stops it, the test fails at once, before its own timeout, naming the endpoints, statuses and total wait.
- **Cleanup deletes** (DELETE calls): 2 attempts 8 s apart, then a warning only; they never fail the test and never spend the budget.
- A 500, any other status, a transport error and ForbiddenHome without a start-up 429 are never retried.
- Every recovery keeps the `recovered from ... 429` line, adds `rate-limit wait N s before attempt K (budget x of 75 s)`, and annotates the test `rate-limited: n recoveries, s s waited`.
- **E (same day):** `waitForRecordSearchable` blamed KI-43 (search index lag) for a search that threw (a 429 read as "index lag"). It now says KI-43 only for a real poll timeout; a thrown error is rethrown with its message and HTTP status, the original kept as `cause`.
**Not measured:** the 2, 6, 15, 22, 28 s table and the 75 s budget are sized from the observed burst lengths, not from a limiter's documented window. Whether real bursts end inside 75 s is unproven until a staging run.

## Consequences
Good: staging bursts no longer fail the shortcuts job; a real ForbiddenHome (RBAC, session) still fails. Bad: a run can hide a rate-limit problem, so the count and the `rate-limited` annotations must be read; a test in a long burst can now wait up to 75 s before it fails; API calls cannot read `Retry-After` (the API client does not expose headers). Offline proof: `npm run check:shortcuts-recovery` (what counts, the waits and limits on a fake clock, the 65 s and 90 s bursts, `waitForRecordSearchable`'s error).

## How to revert
Remove `loadWithRecovery` from `ShortcutsPage.ts` (restore the plain `open`/`waitReady` waits), the `send` override and the budget helpers from `ShortcutsApi.ts`, and delete `startupRecovery.ts`, `startupWait.ts`, `scripts/check-shortcuts-recovery.ts` and its npm script.

## Commit(s)
Not yet committed (2026-12-07, amended 2026-12-08).
