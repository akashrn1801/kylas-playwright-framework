# CI Pipelines

> **Purpose:** How this repo's CI is built — the four sharded GitHub workflows, the shard planner, the formFields carve-out and its sequencing, the Jenkins pipelines (environments, triggers, locks, the sharded engine), required secrets, and timeouts.
> **Read when:** Editing any `.github/workflows/*`, `Jenkinsfile*` or `scripts/plan-shards.ts`; judging whether "CI is green" actually covers your change; adding a shared-config test suite.
> **Size budget:** 40k chars (hard cap 60k)
> **Last verified:** 2026-12-30 @ f22146c

All figures in tables below are generated (`npm run docs:refresh`), never hand-typed. If a number looks wrong, refresh; do not edit it.

## 1. Suite size right now

<!-- GEN:suite-totals:START -->
**1056 tests** in **41 spec files** (UI 623 · RBAC 433)
<!-- GEN:suite-totals:END -->

<!-- GEN:tag-counts:START -->
`@smoke` 54 · `@regression` 1038 · `@prodSafe` 75
<!-- GEN:tag-counts:END -->

## 2. Pipeline matrix (generated from the workflow / Jenkinsfile text)

<!-- GEN:workflow-matrix:START -->
| Pipeline file | Trigger | Scope (`--grep`) | `--workers` | Sharded by planner |
|---|---|---|---|---|
| `dev.yml` | push → dev | @smoke | 1 | no |
| `main.yml` | manual | full suite / selective | 2 | yes |
| `prod.yml` | manual | @prodSafe | 2 | no |
| `qa.yml` | push → qa | @regression | 2 | yes |
| `rerun-failed.yml` | manual | full suite / selective | 2 | no |
| `runner-image-canary.yml` | manual + schedule | no tests | — | no |
| `sandbox.yml` | push → sandbox | full suite / selective | 2, dynamic | yes |
| `stage.yml` | push → stage + manual | full suite / selective | 2 | yes |
| `staging-promotion-gate.yml` | manual | full suite / selective | — | no |
| `Jenkinsfile` | Jenkins | @prodSafe, @regression, @smoke | 2 | yes (listed branches only) |
| `Jenkinsfile.prod` | Jenkins | @prodSafe | 2 | no |
| `Jenkinsfile.qa` | Jenkins | @regression | 2 | no |
| `Jenkinsfile.sandbox` | Jenkins | full suite / selective | 1 | no |
| `Jenkinsfile.staging` | Jenkins | full suite / selective | 2 | no |
<!-- GEN:workflow-matrix:END -->

CLI `--workers` always wins over `playwright.config.ts` and the `WORKERS` env var. `staging-promotion-gate.yml` passes no `--workers`, so it is the one path where `WORKERS` is actually read. "Sandbox" workers are decided at runtime (`dynamic`).

## 3. Branch strategy and which pipeline protects what

```
feature/* → dev → qa → stage → prod → main        sandbox = pre-PR check, reset to dev each time
```

| Branch | Primary CI | Scope (from the workflow, verified) |
|---|---|---|
| `sandbox` | `sandbox.yml` (push) | Selective via `.github/scripts/detect-tests.sh`; escalates to `--grep @regression` when core files change; falls back to `@smoke` with no changed files |
| `dev` | `dev.yml` (push) | `@smoke` |
| `qa` | `qa.yml` (push) | `@regression` |
| `stage` | `stage.yml` (push + manual) | Full suite, no `--grep` |
| `prod` | base `Jenkinsfile` (branch `prod`) | `@prodSafe`. `prod.yml` is a manual fallback (`workflow_dispatch`) |
| `main` | base `Jenkinsfile` (branch `main`) | Full suite, no `--grep`. `main.yml` is manual only and also runs the full suite |

Jenkins: the base `Jenkinsfile` (every branch of the multibranch job) runs tests only for `prod`, `main` and manual builds; `Jenkinsfile.qa`, `.staging`, `.prod`, `.sandbox` are manual fallbacks (section 5.1). `staging-promotion-gate.yml` is not `stage.yml`: manual-only, runs against `STAGING_*` secrets, then after approval in the `production-approval` Environment auto-merges `staging` into `prod`.

"CI passed" means different things per branch (rule 23 in CLAUDE.md): dev proves smoke only; qa proves `@regression`; only stage / main / the Jenkins `main` run (sharded or not) prove the full suite.

## 4. The four sharded workflows (`qa.yml`, `stage.yml`, `main.yml`, `sandbox.yml`)

GitHub-hosted jobs have a hard 6-hour ceiling (`timeout-minutes` above 360 does nothing); a single-job full run exceeded it, so sharding is the structural fix.

```mermaid
flowchart LR
  P[plan / detect<br/>plan-shards.ts] --> R[run-tests<br/>matrix: core shards]
  R --> F[run-formfields-tests<br/>matrix: one shard per entity]
  P --> M
  R --> M[merge-and-report<br/>always]
  F --> M
```

| Job | Needs | Runs when | `timeout-minutes` |
|---|---|---|---|
| `plan` (`detect` in sandbox) | none | always | 15 (`plan`); sandbox `detect`: none set (GitHub's default applies) |
| `renew-session` (sandbox, qa, stage) | sandbox: `detect`; qa/stage: none (runs beside `plan`) | always | 15 |
| `run-tests` | `plan` / `detect` (sandbox, qa, stage: also `renew-session`) | all plan outputs present (sandbox: also `run_scoped_tests == 'true'`, i.e. skipped when only formFields was selected) | 180 |
| `run-formfields-tests` | `run-tests` (qa/stage: also `renew-session`; sandbox: `detect`, `renew-session`, `run-tests`, `rerun-failed`) | `!cancelled()`, i.e. after core shards finish in ANY result; sandbox, qa and stage also require `renew-session` succeeded; sandbox also `run_formfields_track == 'true'` | 180 |
| `reset-field-config` | `run-tests`, `run-formfields-tests` (qa, stage, main: also `rerun-failed`) | `always()` (sandbox: also `run_formfields_track == 'true'`) | 35 job / 25 step |
| `merge-and-report` | all of the above incl. `reset-field-config` and, in qa/stage/sandbox, `renew-session` (all four also `rerun-failed`) | `always()` | 30 |
| `rerun-failed` (sandbox) | `detect`, `renew-session`, `run-tests` (runs BEFORE shortcuts and formFields) | `!cancelled()`, `renew-session` succeeded, `vars.RERUN_SHARD == 'on'`, `run_scoped_tests == 'true'` | 180 |
| `rerun-failed` (qa, stage, main; 2026-12-18) | `plan`, `run-tests`, `run-shortcuts-tests`, `run-formfields-tests` (qa/stage: also `renew-session`): it runs LAST | `!cancelled()`, (qa/stage) `renew-session` succeeded, `vars.RERUN_SHARD_QA` / `_STAGE` / `_MAIN` `== 'on'` | 60 |

- **Rerun shard in qa, stage and main (2026-12-18, [ADR 0015](./adr/0015-skip-passed-formfields-on-rerun-and-rerun-shard.md), not yet run anywhere):** the same job as sandbox's, copied, but placed LAST (`needs` every test job, so it cannot take session window or account time from them; `reset-field-config` and `merge-and-report` wait for it), off unless its own variable is exactly `on` (`RERUN_SHARD_QA`, `RERUN_SHARD_STAGE`, `RERUN_SHARD_MAIN`; merging changes nothing), cap `RERUN_MAX_TESTS_<QA|STAGE|MAIN>` default **20** (more failed or did-not-run tests than that = no rerun), job `timeout-minutes: 60` and `--global-timeout=2400000` (a test cut off by it is did-not-run, never a pass), `--retries` 0. It selects only core tests (`blob-report-<env>-[0-9]*`); a serial file is rerun whole, so a serial block runs again from its first test; formFields and shortcuts tests are never rerun. **Session:** the job logs in on its own runner from `globalSetup`; a live session returns the same token with what is left of it, an expired one is replaced by a fresh one. qa and stage set `SESSION_MIN_REMAINING_FOR_RUN_MS: '4500000'` (75 min = cap + margin) with `SESSION_ENFORCE_WINDOW: '1'`: a session with less left fails at minute 1, the step exits 0, no blob is written and the first run stands (warning annotation). main has no `renew-session` and no enforced window (`check:run-window`): a short session only warns. qa and stage also upload `run-meta-<qa|stage>` (14 days), which lets the manual `rerun-failed.yml` rerun their runs. Guard: `npm run check:ci-uploads` (uploads, and the job's wiring: runs last, own switch, 60 min, cap 20, window rules). dev.yml (smoke gate, no shards) and prod.yml (read-only, shared account) deliberately have none. main.yml is a manual fallback; the Jenkins `main` run has no rerun.
- **Rerun shard (`sandbox.yml`, 2026-11-03, [ADR 0015](./adr/0015-skip-passed-formfields-on-rerun-and-rerun-shard.md), not yet run):** job `rerun-failed` (`playwright-rerun (failed+flaky)`) sits between the core shards and formFields (`detect → run-tests → rerun-failed → run-formfields-tests → reset → merge`), only with repo variable `RERUN_SHARD == 'on'` (else skipped; `RERUN_MAX_TESTS` 60, `RERUN_RETRIES` 0, `RERUN_INCLUDE_FLAKY` false). It picks failed, flaky, timed-out, cut-off and did-not-run core tests from the shard blobs (`scripts/rerun-select.ts`; serial files whole; formFields never), reruns them once and uploads `rerun-*` artifacts (never named like `blob-report-*` / `misc-errors-*`); `merge-and-report` combines them (`scripts/combine-rerun.ts`) into one report and one email. Manual: `.github/workflows/rerun-failed.yml` (`run_id`, `env`, `include_flaky`; group `kylas-<env>`). Kill switch and rollback: ADR 0015.
- **Re-run of a core shard in `sandbox.yml` (2026-11-03, [ADR 0015](./adr/0015-skip-passed-formfields-on-rerun-and-rerun-shard.md), not yet run):** GitHub re-runs the dependent formFields, reset and merge jobs. Each formFields job first runs `.github/scripts/formfields-attempt-gate.sh ff` and skips its remaining steps if the same job passed in an earlier attempt (log "formFields <entity> already passed in attempt N — skipped"); `reset-field-config` skips when no formFields job ran tests in this attempt; attempt 1 and "Re-run all jobs" run normally. All `sandbox.yml` uploads use `overwrite: true`; `merge-and-report` reads the earlier attempt's artifacts for skipped jobs (UNVERIFIED on GitHub). qa/stage/main: the same gate (3 references each) and, for a core shard re-run, the last-placed rerun job runs again.
- **Session renewal (`renew-session`, sandbox since 2026-11-20, qa and stage since 2026-12-03, [ADR 0022](./adr/0022-ci-session-window-renew-guard-and-state-replace.md); written, not yet run in qa/stage):** a login inside a live session returns the same token, so a run that starts on a session an earlier run or a laptop left behind has only what is left of it (qa 47025408944 / stage 47025905352 began with 72-82 min). The API-only job logs a role out and in once when under **480 min** are left (`SESSION_MIN_REMAINING_FOR_RUN_MS: '28800000'`; the shards check 240). Every test job needs it; a failure skips them and is named in the email. The qa, stage and sandbox shard and formFields steps also set `SESSION_ENFORCE_WINDOW: '1'` (not sandbox's rerun step; the qa and stage rerun step enforces its own 75 min window): `globalSetup` fails at minute 1 on a short session instead of warning (`npm run check:run-window`, `npm run check:renew-session`). `main.yml`, `prod.yml`, `dev.yml`, `rerun-failed.yml` and Jenkins have no renewal (deliberate, ADR 0022). The renewal logs the account out for every holder: no local run on QA or staging while a qa/stage run could start; a dev smoke run that fails with `001002` at a qa start is simply re-run. **Re-run rule (2026-12-30):** on qa and stage always use "Re-run all jobs" for a run older than about 4 h. GitHub's "Re-run failed jobs" re-runs only failed jobs and their dependents and keeps the results of jobs that succeeded, so `renew-session` is not run again and a late attempt starts on whatever session is left (documented GitHub behaviour). From attempt 2 the `globalSetup` failure says so (`GITHUB_RUN_ATTEMPT`). That qa run 49980696960 attempt 2 behaved this way is unconfirmed until its job list is checked.
- **Manual `rerun-failed.yml` session window (2026-12-30, G7; dispatch-only, unproven on GitHub, KI-104):** it has no `renew-session` and never logs the account out, so its run step enforces its own 75 min window (`SESSION_MIN_REMAINING_FOR_RUN_MS` 4500000, `SESSION_ENFORCE_WINDOW=1`) with the "wait" message (`SESSION_WINDOW_FIX=wait`: dispatch again after the session end). A refused window stops the job before history and email (`exit 1`), so no "combined" result is written for a rerun that never ran.
- **Why formFields runs after core, not beside it:** starting both put every job through `globalSetup` against one backend at once (429s). `needs` alone would skip formFields on any core failure, so `if: !cancelled()` is required. Cost: roughly double wall-clock. [ADR 0007](./adr/0007-sequence-formfields-after-core.md).
- **`merge-and-report`:** downloads every shard's blob report, `npx playwright merge-reports --config=merge.config.ts`, aggregates misc-errors (`scripts/merge-misc-errors.ts`), then `npm run history:sync || true` and `npm run notify || true`; `allure-playwright` is excluded from the merge config. See [REPORTING.md](./REPORTING.md).
- **`reset-field-config`** (qa, stage, main, sandbox; not `prod.yml`): after both tracks it runs `npm run reset:field-config -- --env <env>` (main adds `--confirm-prod`, `environment: production`) to blank the 18 dedicated form-field limits and uploads `field-config-reset-<env>`. Job- and step-level `continue-on-error`, the step always exits 0. [ADR 0009](./adr/0009-field-config-reset-and-account-lock.md); unproven: see "Open" below.
- **Concurrency groups** (`cancel-in-progress: false`): `kylas-qa` (`qa.yml`), `kylas-staging` (`stage.yml`, `sandbox.yml`), `kylas-prod` (`main.yml`, `prod.yml`). `dev.yml` and `staging-promotion-gate.yml` are in no group, and no group sees Jenkins (own locks and guard, section 5.1).
- **Open (not facts, [KI-34](./KNOWN_ISSUES_ACTIVE.md)):** whether job-level `continue-on-error` protects the run conclusion on a job timeout; whether an approval-waiting run holds its group; whether `main.yml` needs a separate approval for the reset job (then `merge-and-report` waits); `always()` after force-cancel; a pending `stage` run can be displaced by a `sandbox` push. Timeouts 25/35 min are guesses; `merge-and-report` now waits up to that long.
- **Browser install is bounded** (all workflows with the step): `bash .github/scripts/install-playwright-browsers.sh --with-deps` under a step `timeout-minutes: 10`: 2 attempts x 300 s (the last clamped to the remaining budget, about 576 s worst case), 5 s backoff, apt connection timeouts, leftover apt-get reaped, 60 s dpkg lock wait; all attempts failing fails the job with an annotation. Values come from measured healthy installs (24-139 s). **Apt mirror override** (2026-10-26): the runners' `azure.archive.ubuntu.com` mirror regularly degrades to a trickle that apt timeouts cannot catch (5 of 21 installs in run 39934344278), so with `--with-deps` the script first rewrites every `/etc/apt` file naming it to `https://archive.ubuntu.com/ubuntu/` (`http://` until 2026-12-03: stage run 47152347281 showed `Ign` for the http InRelease files on all 5 shards); since 2026-11-24 `<region>.ec2.archive.ubuntu.com` is covered too (smoke test `npm run check:apt-mirror`). It logs each changed file and fails with an annotation if an azure reference survives a rewrite that changed something; with nothing to rewrite it logs that and continues. Disable with `APT_MIRROR_OVERRIDE=off` in the step environment (workflow edit) or by changing the script default. See the 2026-10-07 entry in [sharding-and-locks.md](./known-issues/sharding-and-locks.md).
- **Runner image is a repository variable** (all 25 jobs in the 7 workflows): `runs-on: ${{ vars.RUNNER_IMAGE || 'ubuntu-24.04' }}`; nothing moves to a newer image by itself, and **changing `RUNNER_IMAGE` moves every pipeline at once, `prod.yml` and `main.yml` included.** Why: `ubuntu-latest` moved to Ubuntu 26.04 (2026-10-19 to 2026-11-19) and Playwright 1.60 fails there (`does not support chromium on ubuntu26.04-x64`, main run 39456246717). Set it with `gh variable set RUNNER_IMAGE --body ubuntu-24.04`; roll back by setting it back, no commit. **Removal condition:** Playwright supports 26.04 and one sandbox run has passed on `ubuntu-26.04`.
- **Runner image canary** (`runner-image-canary.yml`): `workflow_dispatch` plus Mondays 05:17 UTC; installs the browsers for four (Playwright, image) pairs (`ubuntu-24.04` + locked, `ubuntu-26.04` + locked, `ubuntu-26.04` + newest, `ubuntu-latest` + newest; newest via `npm install --no-save`; no secrets, tests or writes) and prints a `VERDICT Playwright <version> supported/NOT supported on <os>` line per pair. Only 24.04 + locked red is an alarm. Scheduled workflows run from the default branch (`dev`); the install script stops after the first unsupported-OS failure.
- **Shard completeness** (`merge-and-report` in qa, stage, main, sandbox): `.github/scripts/verify-shard-completeness.sh <env> <core shards> <formFields shards>` counts downloaded blob zips against expected (core + the formFields entities that ran; sandbox: the selected count, others 6), writes `reports/<env>/shard-completeness.json` and annotates. It always exits 0 so merge/history/notify/reset still run; the email and history react to the JSON ([REPORTING.md](./REPORTING.md)).
- Every shard uploads `blob-report-*`, `misc-errors-*` and `playwright-test-results-*`; the merged report is `playwright-report-<env>`. qa, stage, main and sandbox shards also upload a few-KB `capacity-<env>-<shard>` artifact (pre-run snapshot from `globalSetup`, post-run reading from `globalTeardown`; 3 days) that `merge-and-report` downloads into `reports/<env>/capacity/` for the email's Account capacity section ([ADR 0019](./adr/0019-capacity-gate-before-any-test.md)).

### 4.1 Shard planner (`scripts/plan-shards.ts`)

Replaces Playwright's blind `--shard=N/M`: runs `playwright test --list --reporter=json`, drops the shared-config suites' files, then computes `shards = ceil(tests / capacity)` from the real list (capacity 125 tests <!-- doc-figure-ok -->, the single constant `SHARD_CAPACITY`, overridable per call with `--tests-per-shard`; from measured throughput at 2 workers, ~90 min per shard) and fills the spec FILES largest-first into the lightest shard, so shards differ by a few tests ([ADR 0023](./adr/0023-shortcuts-tests-run-as-their-own-ci-stage.md) amendment 2026-12-08; `npm run check:shard-plan`). A file is never split; capacity is a target, not a limit. Output (`shard_total`, `shards_json`, `test_count`) goes to `$GITHUB_OUTPUT`, or to stdout locally. Current plan:

<!-- GEN:shard-plan:START -->
| Scope | Core shards (file-atomic) | Tests per core shard | Shortcuts stage tests (own job) | formFields shards (fixed, one per entity) |
|---|---:|---|---:|---:|
| `--grep @regression` (qa, escalated sandbox) | 5 | 131 / 97 / 106 / 134 / 114 | 57 | 6 |
| full suite (stage, main) | 5 | 131 / 97 / 106 / 134 / 114 | 57 | 6 |
<!-- GEN:shard-plan:END -->

Locally: `npx ts-node scripts/plan-shards.ts --grep @regression` (read-only). Decision record: [ADR 0003](./adr/0003-file-atomic-shard-planner.md).

### 4.2 formFields carve-out

The Form Field Limit tests mutate one shared, account-wide field configuration. A file lock only protects workers on one filesystem and each CI shard is its own VM, so a UI file and its RBAC file on different shards raced. The fix is structural:

- `config/sharedConfigSuites.json` lists the suite directories and entities; `plan-shards.ts` reads it for its exclusion, so no workflow edit can leak those files back into bin-packing.
- Each sharded workflow has a **fixed** `run-formfields-tests` matrix (`entity: [lead, contact, company, deal, task, productsAndServices]`), one shard per entity running its UI + RBAC pair via explicit paths. `npm run check:formfields-matrix-sync` fails if a matrix drifts from the JSON; run it when adding an entity.
- Not a dynamic matrix: it would add a `needs: plan` hop to a job that had none (sandbox is the exception: `detect` is already a dependency).

Decision record: [ADR 0002](./adr/0002-formfields-carve-out-from-sharding.md); lock design: [ADR 0005](./adr/0005-heartbeat-based-lock.md); serial scoping: [ADR 0006](./adr/0006-serial-sub-blocks.md); dedicated fields: [ADR 0001](./adr/0001-dedicated-custom-fields.md). History: [known-issues/sharding-and-locks.md](./known-issues/sharding-and-locks.md).

### 4.2a Shortcuts stage (`run-shortcuts-tests`, job name `playwright-shortcuts`)

The Keyboard shortcuts specs (`tests/ui/shortcuts`, `tests/rbac/shortcuts`) run as their own job after the core shards: they are keyboard-driven and run alone, so other tests keep their shard and a failure here does not touch one. They hold no account-wide state, so this is **not** a shared-config suite; its directories live in `config/stageSuites.json`.

- **Planner:** qa, stage and main call `plan-shards.ts --split-stage-suites` (removes the stage's files first, then packs and balances the rest; the shard count follows the tests the shards really run); sandbox does it in `detect` via `.github/scripts/split-shortcuts-target.sh`. The 4.1 figures are the core plan after the carve-out.
- **Job:** `needs: [renew-session, run-tests]` in qa and stage, `[run-tests]` in main, `[detect, renew-session, run-tests, rerun-failed]` in sandbox (only when `run_shortcuts_track` is true). One job, no matrix, `timeout-minutes: 180`, `--workers=2` (sandbox: the `detect` value), no `--retries`, `SESSION_ENFORCE_WINDOW=1` in qa and stage. `run-formfields-tests` needs it.
- **Reporting:** artifacts `blob-report-<env>-shortcuts`, `misc-errors-<env>-shortcuts` and the capacity files, merged like a shard; the formFields attempt gate (ADR 0015) skips it when it already passed (the step is still named "Run formFields tests for shortcuts": the gate matches that name). No rerun for it in sandbox.

Decision record: [ADR 0023](./adr/0023-shortcuts-tests-run-as-their-own-ci-stage.md).

### 4.5 Artifact steps: one retry for the merge inputs (2026-12-08, KI-94)

One network timeout (ETIMEDOUT) on an `actions/upload-artifact` step turned the formFields (task) job red after its tests passed, and the merge reported the run INCOMPLETE. In all four workflows every upload step follows one pattern (`npm run check:ci-uploads` fails on any step that does not, and on a deleted one):

- **Every upload:** `id: upload_<kind>`, `continue-on-error: true`, `overwrite: true`. A first failure is a red annotation, not a red job.
- **Merge inputs** (`blob-report-*`, `misc-errors-*`, sandbox's `rerun-blob-*` and `rerun-manifest-*`): a second step right after, `if: always() && steps.<id>.outcome == 'failure'`, same action and `with:`, no `continue-on-error`. If the retry fails too the job fails: the merge needs the file.
- **Diagnostic uploads** (test results, capacity, field-config reset, session info, the HTML report, `run-meta`, rerun test results and misc errors): no retry; a lost one is a red annotation only.
- **`overwrite: true` was missing** on 36 of the 64 first-attempt uploads: 11 each in qa, stage and main (every core, formFields, reset-field-config and merge upload, and the shortcuts capacity one) and sandbox's 3 capacity uploads. Added: without it a same-name repeat is refused, and so is a re-run of a failed job in the same run.
- **Merge download:** sandbox reads `rerun-misc-errors-sandbox` with `pattern` (no wildcard). In `download-artifact` v6 a `name` that does not exist throws `Artifact '<name>' not found`; a `pattern` with zero matches ends "Total of 0 artifact(s) downloaded", exit 0 (read from the action's source, not seen in a run). `continue-on-error` stays on it (optional report, a network failure must not fail the merge). The other single-name downloads (`rerun-manifest-sandbox`, `session-info-*`, `field-config-reset-*`) still show a red step when absent; not changed.
- **A sandbox push of a workflow-only branch:** `detect-tests.sh` diffs the WHOLE branch against `origin/dev`; only `.github/`, `src/utils/`, `package.json` etc. gives `--grep @smoke` (Rule 2), and other files with no module mapping (`scripts/`, `docs/`) fall to `@smoke` too. Any `src/modules/<m>/` file in the branch selects that module instead. The retry path itself needs an upload that fails; a smoke run only shows the happy path (retry steps skipped).

### 4.3 Sandbox's two decide branches

`sandbox.yml`'s `detect` step runs `detect-tests.sh` to choose a target, then:

1. **Escalated** (`TARGET == "--grep @regression"`, triggered by changes under `src/core/`, `src/fixtures/`, `src/auth/`, `playwright.config.ts`, or critical `config/config.ts` edits): calls the planner and enables the formFields track.
2. **Selective** (any other target of at most 150 tests; a larger one is escalated to branch 1 by `.github/scripts/escalate-selective-target.sh`, `SELECTIVE_ESCALATION_THRESHOLD`, KI-79): planner-free (the planner would drop explicitly selected paths). `.github/scripts/split-formfields-target.sh` splits `$TARGET` by the `config/sharedConfigSuites.json` path prefixes: formFields paths go to the per-entity matrix (`run_formfields_track=true`), the rest to `run-tests` as one `--shard=1/1` shard. The step fails loudly if formFields count + scoped count != original count (never run twice, never dropped). <!-- doc-figure-ok -->

   **Sandbox runs only the selected entities (2026-10-08, run 37753304635: a `ProductsAndServicesPage.ts`-only change had moved every formFields test).** `detect-tests.sh` maps `tests/{ui,rbac}/formFields/<entity>FieldLimits(.rbac).spec.ts` and `<entity>FormFieldLock.ts` to that entity, and a `src/modules/**` or `src/data/factories/**` file to the entities whose formFields specs import it (from the real import text); shared files (`FormFieldsConfigPage.ts`, `formFieldLockFactory.ts`, `formFieldsTestLock.ts`, `config/sharedConfigSuites.json`, any unrecognised file in the formFields dirs) and escalated runs select all. It writes `formfields_entities_json` (placeholder `["none"]`, never `[]`) to `$FORMFIELDS_ENTITIES_OUT`; the workflow cross-checks it against the split paths, uses it as the matrix and counts its length as the expected formFields blobs. `reset-field-config` still resets all 18 fields. qa/stage/main keep the fixed 6-entity matrix.

| Case | `run_scoped_tests` | `run-tests` | `run-formfields-tests` (sandbox: selected entities; qa/stage/main: 6) | blobs expected by `merge-and-report` |
|---|---|---|---|---|
| formFields only | false | skipped (not failed) | runs (`!cancelled()`) | 0 + E |
| formFields + other module | true | other module only, 1 shard | runs | 1 + E |
| escalated `@regression` | true | planner shards, formFields excluded | runs | N + 6 |

`E` = selected formFields entities on sandbox (1-6); fixed 6 on qa/stage/main.
| no formFields (path target or `@smoke`) | true | as before | skipped | 1 |

`--grep @smoke` (fallback) still matches 18 `@smoke` formFields tests in the single scoped shard (small, read-only; unchanged).

Workers: 2 when the rest-of-suite count is above 50, else 1; the formFields track is always 2. `detect-tests.sh` maps changed files to modules (module dir, `tests/ui/<m>/`, `tests/rbac/<m>.rbac.spec.ts` or `tests/rbac/<m>/`, factories via a singular→plural table) and greps formFields specs for import dependencies.

### 4.4 `PLAYWRIGHT_IMAGE`: run the browser jobs in the Playwright image (sandbox only, written 2026-11-24; canary green, no sandbox run uses it yet)

**What it does.** When the repository variable `PLAYWRIGHT_IMAGE` is set, four `sandbox.yml` jobs (`run-tests`, `rerun-failed`, `run-formfields-tests`, `reset-field-config`) run in that container (`container: ${{ vars.PLAYWRIGHT_IMAGE && fromJSON(format('{{"image":"{0}","options":"--ipc=host"}}', vars.PLAYWRIGHT_IMAGE)) || null }}`). The image carries Chromium and its libraries, so the `Install Playwright browsers` step is skipped and there is no `apt-get` (the install stalled on a slow Ubuntu mirror in sandbox runs 37669596623, 37753304635, 39934344278, 44464192762). `detect`, `renew-session` and `merge-and-report` never run in it; `qa.yml`, `stage.yml`, `main.yml`, `dev.yml`, `prod.yml`, `rerun-failed.yml` and the promotion gate ignore the variable and keep the bounded apt install (section 4).

**Switch on / off.** Repository variable only: name `PLAYWRIGHT_IMAGE`, value `mcr.microsoft.com/playwright:v<locked Playwright>-noble` (today `v1.60.0-noble`). Off = delete or empty it: every job returns to the host and the apt install, no file change. It moves the next sandbox run only.

**Version-pinning rule.** The tag must equal the `@playwright/test` version in `package-lock.json` (a mismatch leaves no usable Chromium) and `-noble` matches the `ubuntu-24.04` runner. When Playwright is bumped, bump the variable and the canary's `matrix.image` together. `npm run check:playwright-image` checks every image tag in `.github/workflows/` against the lockfile and that every `container:` line reads only `vars.PLAYWRIGHT_IMAGE` or `matrix.image`; it cannot read the variable itself, so that value is checked only by the canary.

**Canary before switching on** (`runner-image-canary.yml`, job `container-canary`): pins its own image in its matrix (plus a host row), so `workflow_dispatch` works without the variable, from a branch that contains the workflow. The container row requires `git`, `node` >= 20, `npm` >= 10, a non-shallow checkout, node 22, the locked Playwright in the image tag, a Chromium launch and built-in `fetch`; `gh`, `jq`, `curl` are informational. Read the `VERDICT` lines.

**What changes in a container job.** Same checkout path, artifact names and paths; headless, so no `xvfb`; the job user is the image default (UNVERIFIED which; no step uses `sudo` or `/home/runner`). **The image has no `gh` and no `jq` (canary run 45379221092)**: nothing in the four jobs may call them (`formfields-attempt-gate.sh` wraps `.github/scripts/formfields-attempt-gate.js`: Node `fetch`, `GH_TOKEN` else `GITHUB_TOKEN`, fails open; `npm run check:formfields-gate`). **git ownership:** the workspace belongs to another uid (`fatal: detected dubious ownership`), so each containerized job has `Trust the workspace for git (container jobs)` (`if: ${{ job.container.id != '' }}`) right after checkout. **Shell:** a container `run:` step runs under `sh -e {0}` (bash-only `<<<`, `mapfile` failed), so the four jobs and the canary set `defaults.run.shell: bash -e {0}`; keep new steps bash-compatible (`actionlint`). **Canary result (2026-11-24, run #10):** the container row passed fully on `v1.60.0-noble` (`Initialize containers` 18 s). Still unverified: a real sandbox run with `PLAYWRIGHT_IMAGE` set (the `job.container.id` condition, the default user, `estimateDuration.ts` git calls and the formFields gate inside the container).

## 5. Other pipelines

- `dev.yml`: `@smoke`, one job, no sharding. `prod.yml`: `@prodSafe` only, manual, `environment: production`. `main.yml` jobs carry `environment: production`; required reviewers there can raise one approval prompt per job (not checkable from the repo).
- Base `Jenkinsfile`: per-stage timeouts (Checkout, Install, Setup Environment, Clear Auth State, Detect Tests), a 24-hour `Approval Gate`, an unsharded `Run Tests` timeout computed from the test count, and a 48-hour pipeline backstop. Unsharded branch → selection mirrors the GitHub workflows (dev `@smoke`, qa `@regression`, prod `@prodSafe`, sandbox `detect-tests.sh`, others full). Sharding, locks and the guard: section 5.1.
- Every pipeline ends the same way: `npm run estimate-duration` (before tests), tests, `npm run history:sync`, `npm run notify`, archive the report.
- Git hooks in `scripts/hooks/` (`pre-commit`, `pre-push`) are installed into `.git/hooks/` (`core.hooksPath` is unset).

### 5.1 Jenkins: environments, locks and the sharded engine

Decision record: [ADR 0012](./adr/0012-jenkins-sharded-runs-locks-and-guard.md). Operating steps: [RUNBOOK.md](./RUNBOOK.md#jenkins-sharded-runs-setup-and-operation). Status: run live on QA on 2026-10-28 (maintainer's report); two core lanes at once still unproven: [KI-47](./KNOWN_ISSUES_ACTIVE.md).

**Who runs tests.** In the base `Jenkinsfile`, Install, Setup Environment, Clear Auth State, the Approval Gate and the test stages admit `prod`, `main` and manual builds (`UserIdCause`) only. Automatic builds of any other branch only check out.

**Environment, account lock and guard.** One function (`kylasEnvFor()`) maps branch to environment; the lock is `kylas-<env>-account` and the guard checks the GitHub workflows that use that environment.

| Branch (base `Jenkinsfile`) | Env | GitHub twin (env) | Guard checks |
|---|---|---|---|
| `main` | prod | `main.yml` (prod) | `main.yml`, `prod.yml` |
| `prod` | prod | `prod.yml` (prod) | `main.yml`, `prod.yml` |
| `stage` | staging | `stage.yml` (staging) | `stage.yml`, `sandbox.yml`, `staging-promotion-gate.yml` |
| `sandbox` | staging (was QA until 2026-10-28; `sandbox.yml` uses staging) | `sandbox.yml` (staging) | same three staging workflows |
| `dev` | qa | `dev.yml` (qa) | `qa.yml`, `dev.yml` |
| `qa` | qa | `qa.yml` (qa) | `qa.yml`, `dev.yml` |
| other (feature branch, manual) | qa | none | `qa.yml`, `dev.yml` |

`Jenkinsfile.prod` (prod), `.qa` (qa), `.staging` and `.sandbox` (staging) take the same lock and guard. Remaining difference from the twins: unsharded Jenkins `dev` runs `--workers=2`, `dev.yml` runs 1 (the sharded path uses 1).

**Selection** (`scripts/jenkins-resolve-selection.sh`, sharded path; the unsharded path keeps the chain above): main and stage full suite; qa `@regression`; dev `@smoke`; prod `@prodSafe`; sandbox `detect-tests.sh` (+ `split-formfields-target.sh`); other branches full. Core workers and `--timeout` follow the twin (main 2/90000, stage and qa 2/120000, dev 1/90000, prod 2/90000, sandbox 2 above 50 core tests else 1, no `--timeout`). Sandbox fails the build if `origin/dev` cannot be fetched or compared.

**Which builds shard.** Only branches listed in the Jenkins global variable `KYLAS_SHARDED_BRANCHES` (comma separated; unset means none), and only when the build may run tests (the rule above: `prod` and `main` on any trigger, others manual). `KYLAS_SHARDING=off` disables sharding everywhere. An automatic build of a listed branch other than `prod`/`main` stays unsharded and skips tests, as today.

| Parameter | Meaning |
|---|---|
| `CORE_LANES`, `FF_LANES` | Concurrent core shards / formFields entities, integer 1-4, default 2; anything else is refused |
| `SHARDED_TEST` | Manual build of a branch not in the list: use the engine, QA only (refused if the branch resolves to staging or prod) |
| `TEST_GREP`, `FF_ENTITIES` | `SHARDED_TEST` only: restrict the core track (letters, digits, `_@.-`); formFields entities from `config/sharedConfigSuites.json`, or `none`; the run is marked partial. No effect on listed branches |

**Sharded run order.** Resolve Mode → Install → Setup Environment → Clear Auth State → Approval Gate → `Sharded Run`: account lock → collision guard → selection and `plan-shards.ts` (`scripts/jenkins-shard-plan.ts` turns its `GITHUB_OUTPUT` file into lines) → one source stash → `jenkins-heavy-run` lock → core lanes → guard → formFields lanes (after core in any result, ADR 0007) → heavy lock released → guard → `reset:field-config` (once, only if the formFields phase started, in a `finally`, 25-minute timeout, a failure only warns) → account lock released. Then `post`: unstash and rename the per-shard blob zips and misc-errors, `verify-shard-completeness.sh`, `merge-reports`, `merge-misc-errors.ts`, `history:sync` and `notify` once; `estimate-duration` is skipped. Lanes take the heaviest unit first onto the lightest lane; each shard has its own workspace, `.env` (no mail secrets), `npm ci`, `storageStates` and `.locks`, under a 180-minute timeout.

**Locks and guard.** Order: account lock, then guard, then (sharded only) `jenkins-heavy-run`. The guard (`scripts/jenkins-collision-guard.sh`, PAT `github-credentials`) fails closed on any hit or non-200 answer and lists the run URLs (statuses `queued`, `in_progress`, `waiting`, `pending`, `requested`). Merge and notify run outside both locks. A hit before formFields or the reset skips it and fails the build.

**Approval.** The approval step logs a wall-clock stamp before and the real age after (a suspended host stretches Jenkins' timeout, [KI-45](./KNOWN_ISSUES_ACTIVE.md)). `Jenkinsfile.prod` and `Jenkinsfile.staging` restrict approval to one Jenkins user; the base `Jenkinsfile` has no restriction.

## 6. Required secrets and variables (names only)

GitHub Actions secrets (all read via `secrets.*`; the only repository variables are the optional `vars.RUNNER_IMAGE` (section 4) and `vars.PLAYWRIGHT_IMAGE` (section 4.4)):

| Group | Names |
|---|---|
| Per environment `QA_`, `STAGING_`, `PROD_` | `<PREFIX>_APP_URL`, `<PREFIX>_API_BASE_URL`, `<PREFIX>_ADMIN_EMAIL`, `<PREFIX>_ADMIN_PASSWORD`, `<PREFIX>_RESTRICTED_EMAIL`, `<PREFIX>_RESTRICTED_PASSWORD` |
| Notification | `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `NOTIFY_TO`, `NOTIFY_CC`, `NOTIFY_FROM_NAME` (Jenkins: credential IDs of the same names, `Jenkinsfile` and `Jenkinsfile.sandbox` only) |
| History ledger / checkout | `PIPELINE_TOKEN` (needs push access to `ci/reporting-history`; every workflow running `history:sync` also needs `permissions: contents: write`) |

Jenkins binds the same names as credentials, plus `github-credentials` for history sync. Only the active `ENV`'s variables are required. Optional knobs: `ENV`, `WORKERS`, `RETRY_COUNT`, `NAVIGATION_TIMEOUT`, `EXPECT_TIMEOUT`, `DEFAULT_TIMEOUT`, `STALE_REPORT_THRESHOLD_HOURS`, `HISTORY_BRANCH_NAME`, `HISTORY_GIT_REMOTE`.

## 7. Open gaps (details in the active list)

- `concurrency:` groups and the reset job are unproven at runtime ([KI-34](./KNOWN_ISSUES_ACTIVE.md); history in [sharding-and-locks.md](./known-issues/sharding-and-locks.md)).
- The sharded Jenkins engine ran live on QA on 2026-10-28, but two core lanes at once is unproven ([KI-47](./KNOWN_ISSUES_ACTIVE.md)), and GitHub cannot see Jenkins runs ([KI-46](./KNOWN_ISSUES_ACTIVE.md)).

## 8. Changing CI safely

Workflow, `Jenkinsfile*` and `playwright.config.ts` edits affect every branch: prepare them as a diff for human review. Verify with `actionlint` (syntax only; it cannot prove runtime job-graph behavior, so the first real run is the proof), `npm run check:formfields-matrix-sync`, `npm run check:ci-uploads` (artifact steps), and a local `plan-shards.ts` run. Triage of CI failures: [RUNBOOK.md](./RUNBOOK.md). Past incidents: [known-issues/ci-pipelines.md](./known-issues/ci-pipelines.md), [sharding-and-locks.md](./known-issues/sharding-and-locks.md).
