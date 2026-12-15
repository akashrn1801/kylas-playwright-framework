# Session Expiry and Auth — Resolved History

> **Purpose:** Resolved incidents about login, JWT/session expiry recovery, URL building for auth calls, credential logging and the shared credential file.
> **Read when:** Touching `AuthManager`, `withSessionExpiryRecovery()`, fixtures' fixture-setup navigation, or investigating a redirect to `/signIn` / "Forbidden" mid-test.
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-08 @ 543eebe

Open items on this topic (JWT lifetime variance, storage-state age) live in `docs/KNOWN_ISSUES_ACTIVE.md`, not here.

### Session-expiry recovery is one shared architecture — 2026-07-09..07-20
- **Symptom:** Five separate "fixes" each recurred; raw `expect(...).toBeVisible/toHaveText/toHaveURL` calls (80 of them, across 7 modules) were silently unprotected against a mid-test redirect to `/signIn`.
- **Root cause:** No cookie session exists — login is `PUT {apiBaseUrl}/users/login`, the JWT sits in `localStorage.token`, every call sends `Authorization: Bearer <payload.data.accessToken>`; clearing localStorage alone redirects to `/signIn`. A second symptom is a URL-unchanged "Forbidden" bootstrap page. A `page.route()` + `route.fetch()` interceptor was built and abandoned: `route.fetch()` itself broke unrelated saves with generic `HTTP 400` — do not retry that approach.
- **Fix:** `BasePage.withSessionExpiryRecovery()` replaced all 80 sites; `authManager.isSessionExpiryPage()` recognises both `/signIn` and Forbidden; `AuthManager.ensureFreshSession()` refreshes proactively (headless login) when the JWT is near expiry, wired into `src/fixtures/index.ts`; `withSessionExpiryRetry()` wraps whole workflow methods (deliberately NOT share/reassign/clone/add-from-panel, which assume a specific detail view).
- **Revert:** Not revertable piecemeal — extend the combinators, don't add a sixth mechanism.
- **Commit:** `a1d8291` (mid-test recovery + `withSessionExpiryRetry`); earlier phases `6f2c734`.

### `buildApiUrl()` is the only URL normaliser — 2026-07
- **Symptom:** `HTTP 404` on ~64–98 tests per CI run; separately `DealsPage.fetchCurrentDealApiData()` silently swallowed the same fault.
- **Root cause:** Hand-rolled copies assumed `config.apiBaseUrl` always includes `/v1`; CI's secret has a different shape. The second copy survived a ripple-check that matched the line but did not read what it did.
- **Fix:** `config.buildApiUrl(path)` strips trailing slashes and appends `/v1` only if absent; both call sites use it.
- **Revert:** n/a — reverting reintroduces both 404 bugs.
- **Commit:** `0276029`.

### ID-capture predicates must use a versioned path — 2026-07
- **Symptom:** A real success toast but "save failed silently" — captured id was `null`.
- **Root cause:** `captureXxxIdFromResponse()` matched bare `.includes('/deals')` / `companies` and raced an unrelated background POST (`/v4/reports/deals`) in 3 places.
- **Fix:** Predicates require `/v1/<module>/` and exclude `/reports/`. Any new capture predicate must do the same.
- **Revert:** n/a.
- **Commit:** unknown — see git log -S'captureDealIdFromResponse'.

### `waitForResponse()` recovery races — 2026-07
- **Symptom:** ID-capture promises after an already-recovered click still timed out silently; `assertNoFormErrors()` (~1.5s) threw before slower (10s+) recovery set its flag; the app's own redirect to `/signIn` aborted recovery navigation with `net::ERR_ABORTED`.
- **Root cause:** Flag-based coordination race in `armResponseWaitWithRecovery()`, and a competing navigation in `tryRecoverSessionForPage()`.
- **Fix:** Synchronous `hasFired()` signal; bounded retry keyed on the `ERR_ABORTED` signature.
- **Revert:** Revert `armResponseWaitWithRecovery()` / `tryRecoverSessionForPage()` in `src/core/BasePage.ts` / `src/auth/authManager.ts`.
- **Commit:** `a1d8291`.

### Credential leakage into plaintext logs — 2026-07-20
- **Symptom:** Real admin/restricted passwords appeared verbatim in every `login.spec.ts` log (`logs/`, gitignored, never committed).
- **Root cause:** `LoginPage.loginWithCredentials()` → generic `BasePage.fill()` logged the filled value unconditionally.
- **Fix:** `SENSITIVE_FIELD_PATTERN` (`password|passwd|pwd|secret|token|api[_-]?key`, now in `src/utils/sensitiveFieldPattern.ts`) is matched against the caller's description; matches log `[REDACTED]`. Description-based on purpose — a DOM `type="password"` check is not reliable.
- **Revert:** n/a — security fix. (Rotating the QA credentials was recommended; not confirmed done.)
- **Commit:** `a1d8291`.

### Cross-worker credential-file race — hypothesis, never confirmed — 2026-08-07..09
- **Symptom:** Two occurrences: `Lead ID not captured after save — cannot proceed (save likely failed silently)` on a Lead test, and a Quotation save `HTTP 500` after three rapid re-auth cycles ("headless re-auth succeeds" then redirect to `/signIn` within seconds), both under `--workers=2`. Isolated single-worker reruns passed 3/3 and 1/1.
- **Root cause:** UNCONFIRMED. Hypothesis: one worker's forced re-login (`Storage state cleared for role: admin` → `Storage state saved`) invalidates the shared `storageStates/<env>/<role>.json` session while another worker's request is in flight. The old claim "AuthManager has no locking around writes" is **contradicted by current code**: `AuthManager.withFileLock()` (mkdir-based lock) plus temp-file + `fs.renameSync` atomic writes exist in `src/auth/authManager.ts` (added with the original cross-process login lock). What remains unproven is a cross-*session* invalidation (a re-login by one worker invalidating another's token), not file corruption.
- **Fix:** None needed for file integrity (locking exists). The old standing instruction "ALWAYS run `--workers=1` — a correctness requirement" is **not true of the repo today**: nearly every CI pipeline runs `--workers=2` (see the generated workflow matrix in `docs/CI_PIPELINES.md`), including the full-suite pipelines. Treat `--workers=1` as a cheap way to remove one variable when diagnosing, not a rule. Making `openCreateForm()` bounded (2026-08-09) turned the hang into a diagnosable error.
- **Revert:** n/a — doc correction.
- **Commit:** `77d90aa` (lock + atomic writes); `unknown — see git log -S'openCreateForm'` for the bounded click.

### `navigateAndConfirmLoggedIn()` landed on neither `/sales/` nor `/signIn` — see ci-pipelines.md
- Fixture-setup navigation classification (`'wrongPage'` outcome) is recorded in `docs/known-issues/ci-pipelines.md` under Build #239.

### FIXED 2026-11-24 — renew-session "logged out (HTTP 200)" but the session end did not change (sandbox 45420781016)
- **Root cause (probe on idle staging, admin, `scripts/probe-logout-login.ts`, 16:53Z):** `src/auth/sessionRenewal.ts` sent the whole login JWT as the logout body. That answers HTTP 200 and revokes nothing (`GET /v1/users/me` with the access token still 200 afterwards). The access token inside it (`payload.data.accessToken`, what `globalSetup.logoutSession` sends) revokes at once: `users/me` 400 immediately, and a login right after, at +5 s, +30 s, +60 s and +5 min all returned ONE new session (new access token `194f1f43de06`, 719 min, expiry 04:53:09Z next day; the JWT string differs per login, the access token and expiry do not).
- **Fix:** the access token is sent; every renew-session step logs fingerprints, iat, expiry and the old token's `users/me` status. No wait is needed. Not probed: the restricted role (same code path; its 11-17 test used the access token).
- **Side effect of the probe:** it revoked the shared admin token; the new admin session ends 2026-11-25T04:53:09Z.
- **Reporting (same day):** a renew-session failure is now named instead of "Incomplete run". `renewSessionsForRun` writes `reports/<env>/renew-session-failed.json` (role, kind `not-renewed-after-logout` / `logout-failed` / `login-failed` / `token-unreadable` / `other`, minutes left, session end, same session or not, the old token's `users/me` status), an `::error title=Session renewal failed — no test ran` annotation and a step summary table; the file travels in the `session-info-sandbox` artifact. `verify-shard-completeness.sh` also writes `cause: "renew-session:<job result>"` into `shard-completeness.json` from `needs.renew-session.result`, so the cause survives a missing artifact. In the email `computeOverallVerdict` returns blocked ("BLOCKED — admin session not renewed", headline "No test ran — …"), the subject carries that label, and the incomplete-run banner says no test job started and the jobs were skipped, not crashed (also in the report-unavailable alert). Tests: `npm run check:renew-session` (30), `npm run check:build235` (54).

### WRITTEN 2026-12-03, not yet run in CI — qa/stage started on a 72-82 min session; the 001002 recovery unlinked a fresh state (qa 47025408944, stage 47025905352)
- **Root cause:** a login inside a live session returns the same token; a local staging run 11 h earlier left the session both runs adopted (`expiry` identical to the millisecond, `504 min left` in the run before). The app's refresh answered `400 001002` ~12 min before its end; the 001002 recovery unlinked the shared state at 04:17:31.7Z, 1.7 s after another worker had saved a fresh admin state at 04:17:30Z, and the next re-auth threw `Session for re-auth <role> is not whole after the token swap` (deals.spec 267/295/316). Consecutive CI runs poison each other the same way.
- **Fix ([ADR 0022](../adr/0022-ci-session-window-renew-guard-and-state-replace.md)):** `renew-session` in qa/stage with a 480 min window (sandbox too); opt-in `SESSION_ENFORCE_WINDOW=1` (qa/stage/sandbox shard and formFields steps) fails at minute 1; a rejected state is replaced by a login, never unlinked (hardened, end-to-end unproven). main, prod, dev, Jenkins: out of scope on purpose.
- **Proof so far:** offline only (`check:renew-session`, `check:run-window`, `check:rejected-session`). Open item and next check: [KNOWN_ISSUES_ACTIVE.md](../KNOWN_ISSUES_ACTIVE.md).

### OPEN (KI-92, unexplained) — one `001002` on the product fixture POST, sandbox run 48043499497 shard 4 (staging) — 2026-12-08
- **Timeline (shard 4 log):** admin login 10:53:05-20, restricted 10:53:20-34; capacity gate (admin) 10:53:38.10; `adminActive` POST /products 38.83 -> `400 {"code":"001002","message":"Uhoh! We are not able to recognize you..."}` at 39.13 (`globalSetup.ts:492`; not retried: `withTransientRetry` retries 429/5xx only); teardown usage read with the same admin token 10:53:39.44 succeeded.
- **Ruled out by the logs:** renew-session (one renewal per role, 10:50:33.2 / 10:50:34.6Z, finished before any shard); a refresh or logout elsewhere (all six jobs report the same session end 22:50:32.942Z; no `001002`, `tokens/refresh`, `/signIn` or re-auth line in shards 1, 2, 3, 5, 6; their admin/restricted tokens were accepted through 10:54); a revoked token (accepted before and 0.3 s after).
- **Open:** shard 5's admin login ran 10:53:31.0-45.9 (the PUT /users/login time is not logged), so an overlap is possible but unproven; why the stagger (20 s x shard id mod 8) cannot rule it out: it spaces login starts only. Needs the request's backend log, or request-level timestamps of the login and the POST.
- **Hardened 2026-12-08, root cause not confirmed (rule 10):** `createFixtureRecovering` in `globalSetup.ts` repeats the fixture POST once on `400 001002` (2 attempts in all) after a lookup by the fixture's unique name (`GET /v1/products/lookup?q=name:...`, best effort: an inactive or just-written product may be missed) shows nothing was written, and `tokenAcceptedByApi` on the owner's token: rejected = `establishRole(owner, browser, true)` (fresh login), accepted = 1 s pause. A recovery logs `fixture <key>: create answered 001002 ...` and records a `globalsetup-transient-retry` event (outcome `retrying`). An existing product, a lookup or token check that cannot be made, a second 001002 and every other answer fail by name at once. Proof: offline only (`npm run check:fixture-recovery`, fake responses; removing the retry fails 3 scenarios). No staging run yet; `grep "create answered 001002"` over a run's log counts uses.

### OPEN (KI-51) — cross-shard admin session storm, sandbox run 40821683680 (staging) — 2026-10-29
- **Timeline (from the log):** `05:24-05:26` every shard logs `token for role admin has 6xx-7xxs remaining`. `05:26:50.147` shard 3: `has only 595s remaining — proactively refreshing`, then `Mid-test session expiry ... re-authenticating headlessly` (two workers, complete 05:26:51-52). `05:26:53` shard 1: `Session expiry detected for admin — redirected to /signIn`. Re-logins then recur on shards 1-4 (05:27:51, 05:29:58, 05:31:43, 05:32:37, 05:34:25) with fresh expiry detections between them. Fresh logins show `42844s` remaining; the cached admin token had about 26 min of life in total.
- **Tests that failed once in the window (all passed on retry):** `deals.rbac:593` (ended 05:29:35, 1.7 min = the whole 102 s setup budget, `/setup`), `quotations.rbac:369` (05:32:21, same), `call-logs.rbac:370` (7.0 min, `PAGEERROR Cannot read properties of undefined (reading 'content')` on each of 5 reloads while redirected to `/signIn`), `call-logs.rbac:468` (8.2 min), `companies.spec:136` (7.0 min, table not visible).
- **Fixed:** `navigateAndConfirmLoggedIn()` took the whole remaining setup budget in its first `/sales/`-vs-`/signIn` race, so `wrongPage` was classified with 0 ms left and the forced `/sales/home` retry never ran; non-final attempts now get half of the remaining budget.
- **Not verified:** that one admin login invalidates older admin tokens (the 3 s gap fits it but proves nothing); why the CI admin token expires in about 26 min while a fresh one lasts about 11.9 h; whether `PROACTIVE_REFRESH_BUFFER_MS` (10 min) should apply in a multi-shard run.
