# ADR 0024 — Shortcuts tests: a bounded recovery from start-up 429s (the one exception to "no retries")

> **Purpose:** Records why the shortcuts tests reload and retry on a start-up 429 although the project forbids retries, and exactly how far the exception reaches.
> **Read when:** You touch `ShortcutsPage.open()/waitReady()/reloadAndWaitReady()`, `ShortcutsApi.createLead()` or `src/modules/shortcuts/startupRecovery.ts`, or see "recovered from ... 429" in a shortcuts log.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-07 @ 0853149

## Status
Accepted — 2026-12-07 (owner decision). Implemented and checked offline; staging run with it pending (KI-83).

## Context
On staging, bursts of HTTP 429 on the app's start-up calls (`users/me`, `users/me/settings`, `users/me/permissions`, `tenants`, `entities/label`) make the app render ForbiddenHome, and `createLead` was rejected with 429 (staging run 2026-12-04, KI-83: KS2b, KS5c, KS9, KS10a, KS10e, KS13a, KS14, KSR2). The feature under test was not at fault. A 429 means the request was rejected, so repeating it is safe.

## Decision
The exception to "no retries" applies ONLY to:
- **Page loads** (`ShortcutsPage`): ForbiddenHome is showing AND at least one start-up call above answered 429 on a Kylas host (exact host match on the app or API host; Sentry, Cloudflare RUM and every other host are ignored) in that load. Then wait (the `Retry-After` when present, capped at 20 s, else 1 s times the attempt, as a clock poll, no `waitForTimeout`), reload, and wait for the app's own ready signal (`waitReady`).
- **Lead creation** (`ShortcutsApi.createLead`, used by `withShortcutsLeads` and KSR2): only on HTTP 429, as an `expect.poll` whose attempt is the probe (intervals 1 s then 2 s, not measured; no sleep).
- **Cap:** 3 attempts in all, then a failure naming the endpoints and statuses (page) or the last 429 (creation).
Any other ForbiddenHome, any other status, any other failure fails at once and unchanged. Nothing outside `src/modules/shortcuts/` changed; `src/core` is untouched.
**Counting:** every recovery logs a warning `recovered from start-up 429 on <endpoints>, attempt N` (page) or `recovered from HTTP 429 on createLead, attempt N` (creation); `grep -c "recovered from"` over a run's output counts them.

## Consequences
Good: staging bursts no longer fail the shortcuts job; a real ForbiddenHome (RBAC, session) still fails. Bad: a run can hide a rate-limit problem, so the count must be read; `createLead` cannot read `Retry-After` (the API client does not expose headers). Offline proof: `npm run check:shortcuts-recovery` (what counts, the cap, third-party hosts ignored).

## How to revert
Remove `recoverFromStartup429`/`waitReadyWithRecovery` from `ShortcutsPage.ts` (restore the two-line `waitReady`), the `createLead` override from `ShortcutsApi.ts`, and delete `startupRecovery.ts`, `startupWait.ts`, `scripts/check-shortcuts-recovery.ts` and its npm script.

## Commit(s)
Not yet committed (2026-12-07).
