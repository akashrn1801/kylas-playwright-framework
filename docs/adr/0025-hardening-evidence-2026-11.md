# ADR 0025 — Hardening evidence 2026-11 (CO12, session expiry): full wording moved from ADR 0016

> **Purpose:** The verbatim CO12 and session-expiry sections of [ADR 0016](0016-first-attempt-hardening-framework-wide.md), moved here to keep ADR 0016 under its budget. The decisions are summarised in ADR 0016; this file keeps the causes, proofs and limits. B2 and B3: [ADR 0026](0026-hardening-evidence-2026-11-b2-b3.md).
> **Read when:** You change `waitForRendered`, the session-refresh buffer or the quotation card check and need the evidence behind them.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-07 @ 6f01da4

## Status
Accepted — decisions dated 2026-11-05 (moved verbatim on 2026-12-07; no decision changed).

## Decisions (CO12: company quotation card, 2026-11-05)
- **Cause:** after the quotation save the test re-opened the company by direct URL. On that fresh page the app threw an uncaught `TypeError: Cannot read properties of undefined (reading 'find')` in `QuotationApprovalStateFieldValue` (pageError in the trace, search response 200 with a normal `approvalState`), the card never rendered and the test waited 15 s for "element(s) not found". Staging 3 of 5 and QA 3 of 8 before B1. In-app rendering right after the save (the app's own `POST /v1/quotations/search`) never crashed in the traces. Not reported to Kylas (owner decision, plan section 8); not worked around by reload or retry.
- **Fix:** CO12 verifies the card in place (as a user does) after awaiting the card's refresh response, which is armed before Save (`fillAndSaveQuotationFromPanel(..., awaitCardRefresh)`, opt-in, other callers unchanged); the 2 s sleep in `CompaniesPage.addQuotationFromPanel` is the armed card-list response instead.
- **Fail fast:** `pageErrorTracker` (attached by `BasePage`, reset on navigation) lets `expectVisibleFailingOnPageError` end the wait 2 s after an uncaught page error when the element still has not rendered, naming the error. The grace keeps a harmless third-party error from failing a slow page. Used only by `assertQuotationListedInCard` so far.
- Proof: staging `--retries=0` CO12 10 of 10 and 5 of 5 (3 workers); the other callers of the changed method (companies.rbac :266 and :354, quotations :498) 9 of 9; offline scenarios: crash fails in 2.5 s with the error, healthy and slow-render-with-benign-error pass, plain timeout unchanged.

## Decisions (session expiry, 2026-11-05)
- **Cause (sandbox run 41825279669, P&S):** the app calls `GET /v1/tokens/refresh/` about 10 min before the token expires and signs the user out when it answers 400 (KI-16). `ensureFreshSession` kept a 10 min buffer, saw 604 s left at test start and lost the race by seconds; `waitForListReady` then sat on /signIn for 2 x 120 s; the P&S `afterAll` read `admin.json` by path (outside its try) and failed with ENOENT after the state file was cleared.
- **Refresh buffer from the token's own lifetime** (`src/auth/sessionLifetime.ts`): `app trigger (10 min) + longest test (8 min) + margin (2 min)` = 20 min, capped at half the token's lifetime (`data.expiresIn`) and never below trigger + margin. A 47 min token is refreshed below 20 min left, a 10 h token behaves as before. globalSetup's local reuse path also re-logs in when the saved token has too little lifetime left.
- **Sign-out racer** in `waitForEntityListPage` and `waitForRendered`: the existing `armSessionExpirySignal` (sign-in navigation or 401 on `/v1/`), registered pages only, cancelled when the wait ends (no zombie listener, see that method's 2026-10 comment). A sign-out runs the existing `tryRecoverSessionForPage` at once; one recovery per `waitForRendered` call, a second sign-out is named. Limit: a page that is ALREADY on /signIn when the wait starts is not covered (no return URL is known there); that case is the old path.
- **afterAll cleanup hooks** (6 formFields UI specs, same bug class) get their context from `AuthManager.getContextWithUsableSession('admin')` inside the try: logs in when the state file is missing or near expiry.
- Proof: see CHANGELOG 2026-11-05. Not proven: the app's own refresh-400 sign-out on demand (the app did not call refresh when the token expiry was shortened in the page), so the racer is proven with a stub app and with a real staging sign-out (storage cleared during the list load), not with the exact refresh trigger.
