# Known Issues — Watch Items, 2026-10 and 2026-11 (open, rotated out of watch-items.md)

> **Purpose:** The oldest half of [watch-items.md](./watch-items.md) (KI-34 to KI-07, written 2026-10 to 2026-11-18), moved verbatim on 2026-12-09 under the size policy in [../CONTRIBUTING_TESTS.md](../CONTRIBUTING_TESTS.md#size-policy). These are still OPEN watch items, IDs unchanged; they are not resolved history.
> **Read when:** a CI, sharding, Jenkins or formFields failure looks like one of KI-34, 36, 38, 37, 12, 13, 14, 45, 46, 47, 15, 18, 19, 01, 02, 06 or 07.
> **Size budget:** 30k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ 6f13e59

Closing one: move a ≤15-line summary to its resolved topic file and delete it here and from the pointer line in the active file.

### KI-34 — Field-config reset job and concurrency groups: never run, GitHub behaviours unconfirmed
- **Status:** unverified (implemented 2026-10-06; only static checks done) · **Since:** 2026-10-06
- **What:** [ADR 0009](../adr/0009-field-config-reset-and-account-lock.md). 11 unconfirmed items (full list: [sharding-and-locks.md](./sharding-and-locks.md)): the tool ran against a real app only as one local dry-run (2026-10-23); timeouts are guesses; GitHub behaviour of `continue-on-error`, approval-waiting runs, `always()` after cancel and a displaced pending `stage` push is unobserved.
- **Next check:** dry-run `npm run reset:field-config -- --env qa|staging|prod --dry-run` while no CI run is active on that account; the first real CI run of each workflow after merge.

### KI-36 — Sandbox formFields split never exercised in a real CI run
- **Status:** unverified (implemented 2026-10-07) · **Since:** 2026-10-07
- **What:** checked offline only (real `decide` script on synthetic file lists, actionlint, `--list`). Unobserved on GitHub: skipped-`run-tests` matrix behaviour; the 180-min scoped timeout. Full list: [sharding-and-locks.md](./sharding-and-locks.md). **Next:** the first sandbox push touching only formFields files: 6 matrix jobs run, `playwright-selective` skipped.

### KI-38 — Sandbox formFields entity selection: never exercised on GitHub
- **Status:** unverified (implemented 2026-10-08) · **Since:** 2026-10-08
- **What:** sandbox runs only the formFields entities `detect-tests.sh` selects; offline only. The dependency rule is direct-import only (a transitively reached file selects nothing). Full list: [sharding-and-locks.md](./sharding-and-locks.md). Revert: 2026-10-08 amendment in [ADR 0002](../adr/0002-formfields-carve-out-from-sharding.md). **Next:** the first sandbox push touching one entity's files: one `playwright-formFields (<entity>)` job and a complete-run email.

### KI-37 — Install-step bound and incomplete-run handling: unproven by a real run's logs
- **Status:** partly confirmed (implemented 2026-10-08; mirror rewrite and a healthy install read in real CI 2026-10-28) · **Since:** 2026-10-07
- **What:** [ADR 0010](../adr/0010-incomplete-run-handling-and-bounded-install.md). Confirmed (sandbox run 40454948545, shard 1): the apt mirror rewrite and a first-attempt install in 28 s (limit 300 s). Still stub-tested only: the retry, the leftover-`apt-get` kill and the 570 s budget (apt-stall cause, run 37669596623, unknown); `syncHistory` via pure functions. Full list: [sharding-and-locks.md](./sharding-and-locks.md). **Next check:** the first real install failure or retry (`Playwright browser install failed` annotation).
- **Update 2026-12-03 (stage run 47152347281, all 5 shards, original and rerun):** the install failed at 300 s + 245 s: the `http://archive.ubuntu.com` InRelease and `noble-updates/main` fetches returned `Ign` while the image's own `https://archive.ubuntu.com/ubuntu/` entry gave Hit/Get; QA installed in 118 s on http. Hardened, `Ign` cause unconfirmed: the mirror rewrite now targets `https://`. Not yet run in CI: check the first stage/qa log for `apt mirror: rewriting ... to https://archive.ubuntu.com/ubuntu/`.

### KI-12 — Sequenced formFields-after-core is not yet proven by a real run
- **Status:** unverified · **Since:** 2026-10-06 (commit `1bd03cc`)
- **What:** `needs: run-tests` + `if: ${{ !cancelled() }}` on `run-formfields-tests`, the conditional product-fixture creation (`src/auth/productFixtureNeed.ts`) and the load-signal table are checked by actionlint and synthetic runs only. `main.yml`'s four non-`plan` jobs carry `environment: production`; required reviewers would add an approval prompt. Wall-clock roughly doubles by design ([ADR 0007](../adr/0007-sequence-formfields-after-core.md)). **Next:** first real run: the three job-graph cases, the "Load Signals by Job" table, `main` approval. Re-run gate: [ADR 0015](../adr/0015-skip-passed-formfields-on-rerun-and-rerun-shard.md).

### KI-13 — `globalSetup` product-reference-data HTTP 400 on staging
- **Status:** unverified · **Since:** 2026-09-04
- **What:** `GET /products/layout?view=create` once returned `HTTP 400` before any test started on staging (QA unaffected; reproduced 2/2 that day). `withTransientRetry()` retries only 429/5xx, so a 400 fails fast. Most likely staging backend contention (2026-07-28); never root-caused. **Next:** needs backend/infra access; replicate `globalSetup.ts`'s two-logins-then-API sequence under load. History: [rate-limits-and-error-pages.md](./rate-limits-and-error-pages.md).

### KI-14 — Jenkins changes not confirmed by a real execution
- **Status:** unverified · **Since:** 2026-09-04 / 2026-09-09
- **What:** the base `Jenkinsfile`'s per-stage timeouts, branch-to-test-selection fix and `github-credentials` binding for `history:sync`/`estimate-duration` were verified structurally only (sharding: [KI-47](#ki-47--sharded-jenkins-two-core-lanes-at-once-still-unproven)). **Next:** the first real run per branch: selection, stage timeouts, a new `runSource: "jenkins"` record in `history/<env>.jsonl`. History: [ci-pipelines.md](./ci-pipelines.md).

### KI-45 — Host suspend stretches Jenkins timeouts (main #13 sat 3,773 min on a 24 h limit)
- **Status:** fix applied 2026-10-28 (sleep masked by the maintainer; not re-checked by Claude) · **Since:** 2026-10-20
- **What:** #13 parked at the approval gate; its 24 h timeout fired 2.6 days later; the journal shows 38.8 h of suspend in that window. Likely (unverified): JVM timers stop in suspend. Fix: sleep disabled ([RUNBOOK](../RUNBOOK.md#jenkins-sharded-runs-setup-and-operation) step 1); the approval step logs the real wall-clock age. **Next:** check those stamps on the next real approval. History: [ci-pipelines.md](./ci-pipelines.md).

### KI-46 — GitHub cannot see Jenkins runs
- **Status:** open (procedural only) · **Since:** 2026-10-28
- **What:** the Jenkins locks and guard keep a Jenkins run from overlapping Jenkins or GitHub runs, but the `kylas-*` concurrency groups only see GitHub runs ([ADR 0009](../adr/0009-field-config-reset-and-account-lock.md)). Dispatching `main.yml`/`prod.yml` (or pushing `qa`/`stage`/`sandbox`) while Jenkins holds the account is not prevented; the guard has a check-then-run window. **Next:** check Jenkins for a running build on that environment first ([RUNBOOK](../RUNBOOK.md#jenkins-sharded-runs-setup-and-operation)); a real fix needs a workflow-side check (maintainer decision).

### KI-47 — Sharded Jenkins: two core lanes at once still unproven
- **Status:** partly confirmed (live 2026-10-28) · **Since:** 2026-10-28
- **What:** [ADR 0012](../adr/0012-jenkins-sharded-runs-locks-and-guard.md). An unsharded sandbox build and a sharded QA build both passed (locks, guard Clear, "All 7 shards reported", merge, history, PARTIAL email). Unproven: 2 core lanes at once, script approvals, `finally` reset after an abort, speed/memory estimates, the guard's PAT. **Next:** a full sharded QA run with the default 2 core lanes ([RUNBOOK](../RUNBOOK.md#jenkins-sharded-runs-setup-and-operation) step 6).

### KI-15 — Real GitHub Jobs API response shape for the "CI Job Stats" card
- **Status:** unverified · **Since:** 2026-09-29
- **What:** `src/notifications/JobStats.ts` assumes `started_at` / `completed_at` / `name` per job from GitHub's documented schema; never seen against a real run's response. The email section also depends on the formFields job-name template.
- **Next check:** first real sharded run — section renders, total is sane, only the notify job is `incomplete`.

### KI-18 — Unmeasured reporting pipeline gaps
- **Status:** open · **Since:** 2026-09-30 / 2026-10-06
- **What:** (a) `syncHistory.ts`, `notify.ts`, `src/reporters/MiscErrorReporter.ts` still use `console.*` instead of `logger` (11 / 1 / 28 call sites); (b) misc errors captured by `ErrorCollector` inside `globalSetup` go to a pid-named worker file that `MiscErrorReporter.onBegin()` deletes; (c) the `/fields` list `ERR_ABORTED` noise is allowlisted; any other `ERR_ABORTED` family needs zero-correlation evidence first. History: [reporting-and-notifications.md](./reporting-and-notifications.md).

---

## C. Code-quality debts (verified in the repo on the date above)

### KI-19 — The escalated sandbox run's formFields track ignores `--grep @regression`
- **Status:** open · **Since:** 2026-10-06
- **What:** Build #186 reported 916 tests, not the 898 `@regression` count: core shards apply `--grep @regression`, each formFields shard runs both spec files with no grep (417 vs 399 tagged). Also: a manual re-run of failed jobs re-runs `merge-and-report` (7 attempts, 7 emails); "Verify all shards reported" counts zips, so a stale blob passes. Arithmetic: [sharding-and-locks.md](./sharding-and-locks.md). **Next:** decide whether formFields should honor the tag filter.

## Accepted behavior / decisions needed (moved from the active list, 2026-11-18)

- **KI-30 — `deriveModuleFromFile()` display names** (`Call-logs`, `ProductsAndServices`, `login.spec.ts` counted under Dashboard) are deliberately unfixed: renaming would break trend continuity in `ci/reporting-history`. Read the code comment above the final name computation before touching it.
- **KI-31 — Lead `fillEditForm()` does not update Timezone/Country/Professional fields** (Contact's updates Timezone and Professional only). Create-only was the lower-risk choice; extending it is a maintainer decision.
- **KI-32 — Company Website validation has no negative test** (the custom `UrlField` does).
- **KI-33 — Quotation report entity type is deployed to QA only** (as of 2026-09-09; **UNVERIFIED**: `ReportsPage.ts` comments disagree on stage/prod and nothing in the repo settles it); the two tests that need it self-skip via a live presence check — re-verify per environment ([ci-pipelines.md](./ci-pipelines.md), [reports-module.md](./reports-module.md)).

### KI-01 — FFPS5: stable across re-testing, root cause unconfirmed
- **Status:** inconclusive (currently stable; original symptom never reproduced) · **Since:** 2026-09-23 (re-investigated 2026-09-28)
- **What:** `FFPS5 admin should confirm typing exactly the minimum allowed characters in the Text field is accepted when creating a product` (`tests/ui/formFields/productsAndServicesFieldLimits.spec.ts`). Six independent conditions reproduced neither symptom ([form-fields.md](../known-issues/form-fields.md)). **Next:** on a recurrence capture the failing run's `trace.zip` at that moment; do not re-argue from theory. Bounded retries stay as labeled hardening (rule 10).

### KI-02 — FFRPS8 is a load-dependent flake with no prior record
- **Status:** inconclusive · **Since:** 2026-10-06 CI results (reported by the repo owner)
- **What:** `FFRPS8 restricted user should confirm typing too few characters in the Text field is rejected when creating a product` (`tests/rbac/formFields/productsAndServicesFieldLimits.rbac.spec.ts`) fails intermittently under concurrent CI load. **Next:** per rule 21 a clean isolated run proves nothing; look for the same symptom on siblings sharing the P&S form-field lock (`productsAndServicesFormFieldLock.ts`; [sharding-and-locks.md](../known-issues/sharding-and-locks.md)). Maybe related to KI-01.

### KI-06 — Part of the first sharded qa run's elevated flaky count is not root-caused
- **Status:** unverified · **Since:** 2026-09-09
- **What:** 14 flaky tests in that run vs a historical 1–3; 8 are explained by the `wrongPage`-landing and ellipsis-toggle fixes ([ci-pipelines.md](../known-issues/ci-pipelines.md)), the other 6 were never individually traced (no trace-level access then).
- **Next check:** compare the flaky count of the next full sharded qa runs against that baseline before opening an investigation — only a recurring test justifies one.

### KI-07 — `browser.newContext()` CDP Protocol error: one occurrence, cause unconfirmed
- **Status:** inconclusive · **Since:** 2026-08-26
- **What:** a thrown Protocol error during fixture setup in one long multi-worker run (resource-pressure-consistent, never reproduced). The adjacent structural gap (recovery login not wrapped, so setup got one attempt instead of two) was fixed ([locators-and-timing.md](../known-issues/locators-and-timing.md)); the Protocol error itself was deliberately not hardened (rule 10).
- **Next check:** a recurrence with resource metrics (`free -h`, process counts) from the runner.
