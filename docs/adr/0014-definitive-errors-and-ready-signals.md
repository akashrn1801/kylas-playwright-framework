# ADR 0014 — Definitive errors are not retried; interact only on a real ready signal

> **Purpose:** Records three test-framework rules fixed on 2026-11-02 after the sandbox flake review.
> **Read when:** You add a retry, a click-then-verify loop, or a dropdown/panel interaction.
> **Size budget:** 6k chars (hard cap 60k)
> **Last verified:** 2026-12-10 @ b59b763

## Status
Accepted — 2026-11-02 (proven locally on QA and staging; sandbox CI not yet run)

## Context
- A 400 `000000` on lead/contact creates (staging, KI-58) was classified transient and the whole create retried 3 times: an outage became 3 h job timeouts.
- The lead Save click-verify used a 4 s window that started before the click; under CPU load it expired, the retry clicked the disabled in-flight button and failed on a lead that had been created (call-logs:721).
- The lead Notes panel was opened before the lead details loaded, so its list request lacked `targetEntityOwnerId` and got a 400 that the panel never repeats (leads.rbac:411).

## Decision
1. Only transport errors (no response), 429 and 5xx may be retried, with a log line (`src/utils/retryableStatus.ts`). A 400 is a definitive answer and fails at once with its status, code and message.
2. A click's effect is verified from its own consequence (request seen, or the button left the enabled state), measured from when the click resolved. Never re-click a disabled button. A save passes only with a captured, 2xx-confirmed id.
3. Open a panel or dropdown only after its data dependency is visibly loaded (e.g. the lead name in the header); do not reload-and-retry around a 4xx. If the app still answers 4xx, throw with the request as evidence (possible app issue).
4. React-select pickers go through `BasePage.openReactSelectAndWaitForOptions()`: it re-clicks only when no menu is open, and only waits when a menu is open but empty.

## Amendment 2026-12-10 — one named exception
Rule 1 stands for every answer except ONE: an idempotent **lookup GET** (a GET whose path ends in `/lookup` or `/lookup-with-fields`, the live search behind a dropdown) answered HTTP **400 with code `000000` and the exact message `Connection prematurely closed BEFORE response`** (the gateway's connection to the search service closed before it answered; sandbox run #273, deals.rbac:593: `GET /v1/companies/lookup?q=name:...`, 11.55 s, 400). It says nothing about the request, so the search may be repeated on the shared policy (`kind 'lookup'`, `transientPolicy.isPrematureCloseOutcome`), counted as a transient and named in the failure. Never another 400, never another message, never a POST, PUT, PATCH, DELETE or login (the 400 on lead/contact creates of KI-58 stays definitive).

## Consequences
- Fewer hidden failures; a real backend outage now fails in one attempt.
- Remaining modules still use their own `.is-invalid__option` pickers (KI-59).

## Revert
Restore the per-page classifiers and the old click-verify; not advised.

## Amendment 2026-12-07 — exception: `createMeetingOnLead` repeats a 422 / `01503001` (owner decision)
`POST /v1/meetings` right after a lead is created answers 422 `{"errorCode":"01503001","message":"Invalid lead summary response."}` on the first try and 201 about 0.7-2 s later (QA, KI-84). No client-side read signals readiness (`GET /leads/{id}` is 200 during the 422), so a ready-signal poll is not possible. `LeadApi.createMeetingOnLead` therefore repeats the POST ONLY on that status and code: 3 attempts, `expect.poll` intervals 500 / 1000 ms (no sleep), warning "recovered from 01503001" per repeat, any other answer returned as before. Safe because a 422 writes nothing (ADR 0017; checked: 8 runs, one meeting each). Not the `MeetingsPage.saveMeetingRetryOnEntitySummaryLag` code (it waits on page responses, so it cannot serve an API call); same rule, same code.

