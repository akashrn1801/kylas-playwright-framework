# ADR 0022 — CI starts on a session that lasts the whole run: renew in qa and stage, an opt-in guard, a rejected state is replaced, never unlinked

> **Purpose:** Records why `qa.yml` and `stage.yml` renew the account session before any test job, why the renewal window is 480 minutes, what the opt-in `SESSION_ENFORCE_WINDOW` guard does, and why a rejected saved session is replaced instead of deleted.
> **Read when:** Editing a `renew-session` job, `SESSION_ENFORCE_WINDOW`, `src/auth/rejectedSession.ts` or `AuthManager.clearStorageStateIfRejected`; or a CI run fails with "ends at ... less than the ... min run window" or "is not whole after the token swap".
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-03 @ c562351

## Status
Accepted — 2026-12-03 (owner decision). Layers (a) and (b) are proven offline (`check:renew-session` 51 checks, `check:run-window`); (c) is **hardened, end-to-end unproven** (`check:rejected-session`, 15 checks, temp directory and fakes). Nothing here has run on QA or staging yet. Extends [ADR 0017](./0017-check-before-retry-no-double-submit.md) (amendments 2026-11-16 and 2026-11-20).

## Context
A login inside a live session returns the SAME token and expiry (ADR 0017). QA run 47025408944 and stage run 47025905352 (2026-12-03) started their shards on a session with 72-82 min left, left by a local staging run 11 h earlier (same `expiry` to the millisecond). The app's token refresh answered `400 001002` about 12 min before that end; the 001002 recovery then unlinked the shared state file at 04:17:31.7Z, 1.7 s after another worker had saved a fresh admin state at 04:17:30; the next re-auth found no file to restore `userId`, `tenantId`, `userName`, `slingApp` from and threw `[auth] Session for re-auth <role> is not whole after the token swap` (`stateGuard.ts` `putSessionIntoPage`): deals.spec 267/295/316 and many QA failures. A run that follows another CI run within 8 h inherits a short session the same way. Only sandbox had a `renew-session` job, with a window of 240 min.

## Decision
- **(a) Renew in qa and stage.** `qa.yml` and `stage.yml` get `sandbox.yml`'s `renew-session` job (same `scripts/renew-session.ts`; no `needs`, it runs beside `plan`, and sits at the end of the file). `run-tests` needs it; `run-formfields-tests` needs it and requires `needs.renew-session.result == 'success'` besides `!cancelled()`; `merge-and-report` passes the result to `verify-shard-completeness.sh` and downloads `session-info-qa` / `session-info-stage`, so a failed renewal is named in the email. A role with less than the window left gets one `DELETE /v1/tokens/logout` and a fresh login; otherwise nothing.
- **Window 480 min** (`SESSION_MIN_REMAINING_FOR_RUN_MS: '28800000'` in the renew step of qa, stage AND sandbox; the shards still check 240): core shards (180) + formFields (180) + reset (35) + margin. With 240 a session of 241 min passed untouched and reached formFields with about 60. Cost: any session younger than 4 h is renewed, so nearly every run logs the account out once.
- **(b) Opt-in guard.** `SESSION_ENFORCE_WINDOW=1`, set only on the shard and formFields steps of `qa.yml`, `stage.yml` and `sandbox.yml` (sandbox's rerun step is not included; sandbox is where the guard first gets a live no-false-positive run): `globalSetup` fails at minute 1 when the adopted session has less than the run window left, naming the end time, the cause (same token) and the fix (re-run the whole workflow), instead of warning. `ciShortSessionVerdict` in `src/auth/runWindow.ts`. Without the variable (dev, prod, main, sandbox's rerun step, Jenkins, `rerun-failed.yml`) CI still only warns: the CI window is always the full 4 h, which would fail a 10-minute smoke run.
- **(c) A rejected state is replaced, never unlinked** (`src/auth/rejectedSession.ts`): the check leaves the file alone when it no longer holds the token it judged (another worker replaced it meanwhile), and otherwise logs in fresh through `loginAndSaveState(role, { ignoreFreshness: true })` (per-role lock, login slot, temp + atomic rename). A failed login keeps the old file (its user keys stay for a re-auth to restore from, but so does the REJECTED token, so the next re-auth may fail with 001002; the warning says so). A login that returns the very token the API rejected (the session is still live on the backend) is the distinct outcome `replaced-same-token` with its own warning; the caller still treats it as a replacement. `clearStorageState` and `clearAllStorageStates` stay but nothing calls them.
- **(d) Local runs:** no logout script. A local logout would kill a CI run in progress; once (a) holds, a session a laptop left behind is reset by the next qa or stage start. Rule: do not push to `qa` or `stage` while a local run uses that environment (the renewal logs it out).

## Out of scope on purpose
- `main.yml`, `prod.yml`, Jenkins: no renewal. `main`/`prod` drive the production account (a logout there is a different risk), GitHub runs of them are manual and Jenkins owns the branches; no failure of this kind is on record there. A Jenkins or manual run on a short session still only warns.
- `dev.yml` stays out of `kylas-qa`: it runs on QA with no group, so a dev push during a qa run is not serialised; a qa start logs out the dev smoke job's session (see the KI entry for the collision window and the rerun rule). Putting it in the group would make dev wait behind 4-hour runs.

## Consequences
- Every qa/stage run starts on a session of about 12 h or fails early and named; one more short job per run.
- Laptops, Jenkins and a concurrent dev smoke run on the account lose their token when a qa/stage run starts.
- `clearStorageStateIfRejected` in the 509 landing path (`fixtures/index.ts`) is followed by its own `loginAndSaveState`: in CI that is a second login after the replacement (harmless, same account, one extra call).
- (c) touches `src/auth`: a sandbox push with it escalates to the full `@regression` run.

## How to revert
(a): delete the `renew-session` job and its wiring in qa/stage (the three `needs`, the `if`, the two merge steps). Window: remove the env line. (b): remove the env lines; the helper is inert without them. (c): restore the unlink in `clearStorageStateIfRejected`.

## Commit(s)
`d0b42db` (layer a: `renew-session` in qa and stage, 480 min window, `.github`), `330705f` (layer b: `SESSION_ENFORCE_WINDOW` guard), `c562351` (layer c: a rejected state is replaced, never unlinked); docs: the commit after these three.
