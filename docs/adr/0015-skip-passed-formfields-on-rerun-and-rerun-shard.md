# ADR 0015 — A re-run skips formFields jobs that already passed; rerun shard for failed and flaky tests

> **Purpose:** Records how a re-run of one failed core shard avoids repeating the formFields jobs (sandbox first), and the rerun-shard design.
> **Read when:** Editing `.github/scripts/formfields-attempt-gate.sh`, the gate steps or `overwrite: true` uploads in `sandbox.yml`, or starting the rerun-shard work.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-18 @ 82f6c83

## Status
Proposed — 2026-11-03. Amended 2026-11-24 (Final result column) and 2026-11-25 (colour by results only); extended 2026-12-18 to qa, stage and main, placed last, off by default, with the sandbox proof plan (fourth amendment); history in [0015-amendments.md](./0015-amendments.md).

## Context
- formFields jobs `needs` the core shards, so GitHub's "Re-run failed jobs" / "Re-run job" on one failed core shard also re-runs the dependent formFields matrix jobs (80-110 min each), the reset and the merge; a job that passed in an earlier attempt has nothing to prove again (its artifacts stay in the run).
- A transient failure should read as "passed on rerun", not as a red test. (Before the 2026-11-24 amendment a rerun pass counted as Flaky, never Passed, so build #235's email said "Passed 932" next to "2 recovered". Now Passed counts the rerun passes; "Passed first time" and the history keep the first attempt, and a test that failed every first attempt keeps the verdict amber.)

## Decision
- **Attempt gate** (`.github/scripts/formfields-attempt-gate.sh ff|reset`, token `PIPELINE_TOKEN` else `github.token`, `actions: read`): writes `skip=true|false`, always exits 0, never skips on doubt. A formFields job skips every step after checkout when `run_attempt > 1`, the same job name concluded success earlier with its test step succeeded and its `blob-report-sandbox-formfields-<entity>` artifact not expired. `reset-field-config` skips when no formFields job ran tests in this attempt. "Re-run all jobs" (detect re-ran) skips nothing. All `sandbox.yml` uploads use `overwrite: true`.
- **Rerun shard** (`rerun-failed`, job name `playwright-rerun (failed+flaky)`, `needs: [detect, run-tests]`, only when repo variable `RERUN_SHARD == 'on'`; `RERUN_MAX_TESTS` default 60, `RERUN_RETRIES` 0, `RERUN_INCLUDE_FLAKY` false). It merges the core blobs (`blob-report-sandbox-[0-9]*`, `merge-json.config.ts`); `scripts/rerun-select.ts` picks from the blobs (never `.last-run.json`): if the first run has ANY failed, timed-out, cut-off or "did not run" test (a failed formFields test counts) only those are rerun, otherwise the flaky ones; targets `file:line` or the whole file for serial files, never formFields tests, nothing above the cap (a mass failure is an outage). It reruns once with `--workers=2 --retries=$RERUN_RETRIES`, always exits 0, and uploads `rerun-manifest-sandbox` (run id + attempt), `rerun-blob-sandbox`, `rerun-misc-errors-sandbox`, `rerun-test-results-sandbox` (none matches `blob-report-sandbox-*` or `misc-errors-sandbox-*`, so shard completeness is unaffected). formFields `needs` it with `!cancelled()`.
- **Combine** (`scripts/combine-rerun.ts`, in `merge-and-report`): rerun results are appended to the first-run test rows (one report, one email); a rerun pass is Passed, a rerun failure stays failed. Full rules: [0015-amendments.md](./0015-amendments.md).
- **One email**: First run vs Final result, and per test first run → rerun → final ("Passed on rerun"). Details: [REPORTING.md](../REPORTING.md), [0015-amendments.md](./0015-amendments.md).
- **Manual rerun** (`.github/workflows/rerun-failed.yml`, `workflow_dispatch`: `run_id`, `env` qa|staging, `include_flaky`): group `kylas-<env>`, no formFields; reads the run's 14-day `playwright-report-*` and `run-meta-*` artifacts (sandbox runs only), checks out a ref whose `tests/ src/ config/` equal the run's commit, selects, reruns, combines, syncs history under the ORIGINAL build number and sends the one email.
- The run conclusion stays red if any shard failed; the email shows what recovered.

## Amendments 2026-11-24 and 2026-11-25
Final result: the rerun table's second column counts every test that ultimately passed as Passed (instability stays visible inside Passed). Colour by results only: green when all passed in the end, flaky <= `FLAKY_BUDGET` (3) and nothing failed every attempt; amber above that, for a test that passed only on the rerun, or tests that did not run; red for any failure; `RERUN_INCLUDE_FLAKY` defaults to off. Full text and the scenario-matrix bugs: [0015-amendments.md](./0015-amendments.md).

## Consequences
- Re-running a failed core shard costs that shard, the rerun job and seconds for passed formFields jobs. The rerun job re-selects every failed/flaky core test again, including those of shards that were not re-run.
- Limits: the merged HTML report stays the first run (`results.json` is combined); the rerun's misc errors are merged (`misc-errors-sandbox-rerun`); a whole-file rerun of a serial file ignores the shard's `--grep`; formFields tests are never rerun; JobStats shows the latest attempt only.
- **UNVERIFIED (prove on sandbox):** (1) a later attempt's `merge-and-report` downloads artifacts from an earlier attempt (if not, the email says INCOMPLETE, not green); (2) how `attempts/N/jobs` lists a job not re-run; (3) `overwrite: true` replaces the earlier artifact; (4) `PIPELINE_TOKEN` reads the attempts-jobs and artifacts endpoints; (5) `.path` in the runs API is the plain workflow path; (6) `blob-report-sandbox-[0-9]*` globs in `download-artifact`; (7) `spec.line` is equal in first run and rerun.
- Tested offline only: `npm run check:rerun` (unit + 21 end-to-end scenarios), `check:formfields-gate`, `check:build235`, `check:failure-labels`, actionlint.

## How to revert
Switch off: set `RERUN_SHARD` (sandbox) or `RERUN_SHARD_QA` / `RERUN_SHARD_STAGE` / `RERUN_SHARD_MAIN` (2026-12-18) to anything but `on` (the attempt gate stays). Full revert: delete the `rerun-failed` job, its `needs` entries, the download/combine/`run-meta-sandbox` steps and the two `gate` steps (with their `if`, `actions: read` and `overwrite: true` lines) in `sandbox.yml`; delete `rerun-failed.yml`, `formfields-attempt-gate.sh`, `merge-json.config.ts`, `scripts/rerun-select.ts`, `scripts/combine-rerun.ts`, `scripts/check-rerun.ts`, `src/notifications/RerunResults.ts` and `RerunSummary.ts` and their uses in `EmailTemplate.ts`, `NotificationService.ts`, `syncHistory.ts`, `RunHistory.ts`.

## Commit(s)
Not committed (pending review).
