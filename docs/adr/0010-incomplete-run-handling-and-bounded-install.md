# ADR 0010 — Incomplete runs are never green; browser install is time-bounded

> **Purpose:** Records how a run that merged fewer shard reports than expected is surfaced, and why the browser-install step is bounded.
> **Read when:** Changing `verify-shard-completeness.sh`, `ShardCompleteness.ts`, the verdict for missing shards, history exclusion of partial runs, or `install-playwright-browsers.sh`.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-10-26 @ f1858b0

## Status
Accepted — 2026-10-08. Implemented, not yet exercised on a real CI run ([KI-37](../KNOWN_ISSUES_ACTIVE.md)).

## Context
Run 37669596623: two of six formFields jobs hung 3 h in `playwright install --with-deps` (zero tests) and were cancelled by the job timeout. The workflow's shard check only annotated, so the email read `PASSED / Excellent / 277 tests` and history recorded build #189 as a normal run. Evidence: [sharding-and-locks.md](../known-issues/sharding-and-locks.md) 2026-10-07 entry.

## Decision
- The completeness check writes `reports/<env>/shard-completeness.json` and always exits 0. Failing the step would skip the merge, leaving only a "report not available" email, and would not help the reset or notify path. Visibility comes from the annotation, the email and history.
- Verdict: `reported < expected` forces `blocked`/danger "Incomplete Run — N of M shards reported" (checked before every other verdict), a top-of-email banner, and `INCOMPLETE RUN` in the subject.
- History: the record is written but marked `incomplete`; readers exclude it and the email gets an empty delta file. Chosen over skipping the write so the ledger keeps an audit line.
- Absent/garbled JSON = no information, not "complete".
- Install: `install-playwright-browsers.sh` (2 attempts x 300 s, the last clamped to the remaining budget, total 570 s with a worst case of about 576 s; backoff, apt connection timeouts) under a 10-minute step timeout; changed from 3 x 180 s on 2026-10-26 because of a slow apt mirror, observed in sandbox run 39934344278, in every workflow with the step. `timeout-minutes` of the jobs is unchanged. Added 2026-10-08 (run 37753304635, retries hit the dpkg lock): after a timed-out attempt with `--with-deps`, leftover `apt-get` is terminated (TERM then KILL, never dpkg); `DPkg::Lock::Timeout "60"` joins the apt conf; a 570 s total budget clamps each attempt so the script cannot reach the 600 s step limit (the old 3 x 180 s figure ignored the 15 s kill grace). Added 2026-10-26: the azure.archive.ubuntu.com apt mirror degrades to a trickle that apt timeouts cannot catch (5 of 21 installs slow in run 39934344278; 40277774212 still in progress when counted), so with `--with-deps` the script rewrites every `/etc/apt` reference to it to `http://archive.ubuntu.com/ubuntu/` (security pocket included; signatures unchanged; the target is `https://archive.ubuntu.com/ubuntu/` since 2026-12-03, `http://` before) and fails with an error annotation if an azure reference survives a rewrite that changed a file; nothing to rewrite = log and continue. Disable: `APT_MIRROR_OVERRIDE=off` in the step environment (a workflow edit) or change the script default. Chosen over `setsid`/process-group kill alone because the leftover is probably outside `timeout`'s group, and over lock-wait alone because a stalled leftover would hold the lock past any short wait.

## Consequences
- A partial run is loud in three places and cannot pollute trends or recurring counts.
- Health score and counts are still displayed for the shards that reported.
- A slow-but-healthy install over the attempt limit costs an attempt; with 300 s then about 245 s, two such attempts fail the job (measured healthy maximum: 139 s, run 39934344278, slow apt mirror).
- qa/stage/main gained a `plan` dependency in `merge-and-report`.

## How to revert
See the Revert line of the 2026-10-07 entry in `sharding-and-locks.md`.

## Commit(s)
Not committed yet.
