# ADR 0026 — Hardening evidence 2026-11 (B2 lock and action budgets, B3 armed waits): full wording moved from ADR 0016

> **Purpose:** The verbatim B2 and B3 sections of [ADR 0016](0016-first-attempt-hardening-framework-wide.md), moved here to keep ADR 0016 under its budget. The decisions are summarised in ADR 0016; CO12 and session expiry: [ADR 0025](0025-hardening-evidence-2026-11.md).
> **Read when:** You change the form-field lock wait, `click()` budgets, `saveAndAwait`, `captureIdFromResponse` or the call-log, quotation-picker and Reports API waits.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-07 @ 6f01da4

## Status
Accepted — decisions dated 2026-11-05 (moved verbatim on 2026-12-07; no decision changed).

## Decisions (B2: lock and action budgets, 2026-11-05)
- **The lock wait names its cause.** `formFieldLockFactory.ts` and `formFieldsTestLock.ts` (leads) stop waiting 15 s before the fixture's own 600 s timeout and fail with the holder id, pid, and its last heartbeat age, instead of the anonymous "while setting up formFieldLock". Proof: two lock instances, the waiter given a 17 s budget, failed after 2.0 s naming the holder (heartbeat 3 s ago); a free lock is acquired as before. The default budget is unchanged (600 s).
- **Lock scope needed no change.** Every lock-holding test mutates the entity's field configuration; the read-only Navigation tests already run on the unlocked `baseTest`. The fixture wait (max holder 480 s + margin) was set in d8363d5.
- **`click()` keeps its legs** (render wait, 15 s click, one recovery with its own render wait). A single shared deadline would shorten the recovery leg of a slow-but-healthy recovery, which the owner's rule forbids; the stacking (about 150 s worst case) is bounded instead by the sign-out racer (recovery starts in seconds) and by `actionTimeout` (CI 90 s lowered to 60 s, owner-approved 2026-11-05: `playwright.config.ts`; the plan suggested 30-45 s, 60 s leaves room for a slow staging under load). Recorded as KI-63.
- The workflows' `--timeout=90000` (main, prod, dev) stays above the new `actionTimeout`, so no workflow change is needed.

## Decisions (B3: response predicates and armed waits, 2026-11-05)
- **`BasePage.saveAndAwait(click, {method, urlRe, description})`** arms a strict response wait before the click and fails with status/code/message when it is not 2xx; `clickWhenReady` checks visible + enabled with labelled expects. Used by contact edit/delete (the modal check follows the answer, KI-22) and task due date.
- **Task create has one strict wait** (`POST /v1/tasks`, any status). The shared `captureIdFromResponse` (quick task, detail quick task, clone) no longer matches any URL containing `/v1/tasks` (e.g. `/search`) and no longer ignores a 4xx/5xx (it waited 60 s).
- **Call-log create** also arms `POST /v1/call-logs`: its answer names why a toast is missing and can supply the id. Null still returns null (`deals.rbac` retries whole creations on a throw).
- **Quotation deal picker:** a QA trace shows `GET /v1/search/deal/lookup` on typing and `GET /v1/deals/{id}` on picking. Both are armed before their trigger (matched on the `q` parameter) and replace a 1 s sleep; `assertStatusOnDetailPage`'s fallback retries.
- **Reports `postAuthenticatedApiData`** (a search POST): 3 attempts, only transport/429/5xx (ADR 0014 section 1), logged; the error carries status and body.
- **leads duplicate-email test** polls `POST /v1/search/lead` for the created id before opening the "View Lead" tab, so index lag fails naming the request.
- **Not changed (KI-64):** `assertNoFormErrors`'s 1.5 s grace and the other per-module sleeps (B6): no sleep-free signal separates "no error" from "toast not rendered yet" without knowing a write was sent.
