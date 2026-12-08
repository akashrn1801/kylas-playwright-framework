# ADR 0023 — Shortcuts tests run as their own CI stage, carved out of the core shards

> **Purpose:** Records why the Keyboard shortcuts specs run in a separate job after the core shards in qa, stage, main and sandbox, and how the planner removes them from the shards.
> **Read when:** Editing `run-shortcuts-tests`, `config/stageSuites.json`, `plan-shards.ts --split-stage-suites`, or `split-shortcuts-target.sh`; or a shortcuts spec is missing from a core shard.
> **Size budget:** 6k chars (hard cap 60k)
> **Last verified:** 2026-12-08 @ 543eebe

## Status
Accepted — 2026-12-03. Built as workflow and planner pieces on the branch `integration/session-and-shortcuts-20261203`; no CI run of the stage is recorded here yet.

## Context
The shortcuts specs (ADR 0021) are keyboard-driven, and the file-atomic planner (ADR 0003) put them in core shards with other modules (QA, `--grep @regression`, before the carve-out: `ui/shortcuts` in shard 1, `rbac/shortcuts` in shard 5). Reading the code, they write nothing account-wide: preferences stay in each test's browser context, and the only shared effect is leads created and deleted by API (INFERENCE: a transient effect on other tests, not observed). So they are not a shared-config suite (ADR 0002) and need no lock.

## Decision
- A separate job `run-shortcuts-tests` (name `playwright-shortcuts`) runs the paths from `config/stageSuites.json` after the core shards and before formFields: `needs: [renew-session, run-tests]` in qa and stage, `[run-tests]` in main, `[detect, renew-session, run-tests, rerun-failed]` in sandbox. One job, no matrix, `--workers=2` (sandbox: the `detect` value), no `--retries` (config default).
- `plan-shards.ts --split-stage-suites` (opt-in; qa, stage and main pass it) packs as before, then removes the stage's files from their bins, so no other file changes shard. Sandbox does the same in `detect` with `.github/scripts/split-shortcuts-target.sh`, and sizes `WORKERS` on the count that still includes the shortcuts tests.
- It uses `!cancelled()` (a failed core shard must not suppress it), the formFields attempt gate (ADR 0015) and artifacts named `blob-report-<env>-shortcuts`, which `merge-and-report` reads. No rerun for this stage in sandbox.
- The stage's directories live in `config/stageSuites.json`, never in `sharedConfigSuites.json`.

## Consequences
- QA after the carve-out: 5 core shards of 70 / 125 / 125 / 123 / 105 tests (548) and 57 shortcuts tests in their own job; the figures table in `docs/CI_PIPELINES.md` is generated.
- One more job per run; it starts after `run-tests` and formFields waits for it, so the run is longer by that job.
- The step is still named "Run formFields tests for shortcuts", because the attempt gate matches that name.
- Where the feature is not deployed the specs skip themselves (ADR 0021), so the job runs and reports skipped tests.

## Amendment 2026-12-08 — the stage files are removed BEFORE packing; the shard count is computed from what the shards run
**Evidence:** sandbox run 48043499497 (staging, `--grep @regression`): the core shards held 70 / 125 / 125 / 123 / 124 / 4 tests (571 in all; shard 4's "Test count: 571" is the total). The planner packed all 628 tests first-fit-decreasing at 125 per shard (124/125/125/123/124/7), then removed the 57 shortcuts tests ("no other file changes shard"): shard 1 lost 54 (to 70), shard 6 lost 3 (to 4). Replayed offline (`--split-stage-suites --grep @regression`): same six figures.
**Change (supersedes "packs as before, then removes", "shard ids kept" and the QA figures in Consequences):** `plan-shards.ts` takes the stage's files out of the selection first, then packs the rest: `shards = ceil(tests / SHARD_CAPACITY)` (125, one named constant in `plan-shards.ts`; never more shards than files), files largest first into the lightest shard. Same selection now gives 5 shards of 113 / 113 / 116 / 115 / 114 (571 tests, 27 files); the unflagged plan (Jenkins) gives 6 of 107 / 106 / 104 / 103 / 103 / 105. A file is still never split; capacity is a sizing target, a shard can end a few tests above it.
**Guards:** `npm run check:shard-plan` (10 one-test files at capacity 2 give 5 shards, 20 give 10, 7 give 4 with the last holding 1; the real list gives 5 shards within 5 tests of each other, no stage file in a shard, no file twice or dropped); `check:shortcuts-stage` rule d no longer asserts that the shard count or any file's shard is unchanged, only that nothing runs twice, nothing is dropped and nothing is invented.
**Not changed:** the job, its `needs`, `config/stageSuites.json`, Jenkins (no flag). The weight is still the test count (no per-file durations are recorded anywhere offline); a runtime queue was designed and deferred.

## How to revert
Remove `run-shortcuts-tests` and its `needs:` entries from the four workflows, drop `--split-stage-suites` from the plan steps, and delete `config/stageSuites.json` and `.github/scripts/split-shortcuts-target.sh`.

## Commit(s)
9259186, 79bb932, 3224099, 04d18a2.
