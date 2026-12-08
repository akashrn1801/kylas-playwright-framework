# ADR 0028 — Module Analytics: one row per module and side, modules read from the disk, no module list

> **Purpose:** Records why the email's module table is built only from the run's report and the spec files on the disk, shows UI and RBAC as separate rows, and how it stays under the size target.
> **Read when:** You touch `buildModuleAnalytics()`, `deriveModuleFromFile()`, `SpecModules.ts` or `scripts/check-modules.ts`, add a module or a Field-Limit entity, or see a module missing from the email.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-08 @ 9e1612c

## Status
Accepted — 2026-12-08 (owner decision). Implemented in `9e1612c`; checked offline (`check:modules`, `check:scenarios`, build #235/239/240 replays, `check:email-size`); no real run with it yet.

## Context
An email showed 19 modules of 20: a full run from before Notes existed. Nothing was capped: the table shows the modules found in the run's report. A hand-kept list goes stale: `SINGULAR_TO_CANONICAL_MODULE_NAME` (five entities) mapped Field-Limit file names to module folders, so a new entity needed a code edit. Since 2026-11-26 UI and RBAC were summed into one row, hiding which side failed or did not run (the build #225 table had listed them apart).

## Decision
1. **Rows:** one per `${type}:${name}` of the run report ("Leads (UI)", "Leads (RBAC)"), sorted by module name then UI before RBAC; history and baseline keys are unchanged (no migration). Login stays inside "Dashboard (UI)".
2. **Modules from the disk:** `listSpecModules()` (`src/notifications/SpecModules.ts`) reads `tests/{ui,rbac}/**/*.spec.ts` through `deriveModuleFromFile()`. A Field-Limit entity is matched to its module folder by `resolveFieldLimitEntity()` (itself, +s, y→ies, case-insensitive). No match: the raw name is kept (the email still goes out) and `npm run check:modules` fails naming the file and the names tried.
3. **Muted "not in this run" rows,** per side from `sides[]` (never for a side not on the disk), only when `shard-completeness.json` exists, is complete and unscoped, a baseline exists and the run ran something.
4. **Totals line:** "N tests, M modules, R rows[, K not in this run]".
5. **`npm run check:modules`:** five checks (names and entity match; no collapse into one row; a one-test-per-spec report has every row; `expected-test-counts.json` = the disk; every `src/modules/<m>` has a spec or an importer) plus offline self-tests.
6. **Size:** "Slowest Tests by Module" is one block per module with its three slowest tests across both sides ("UI: "/"RBAC: "); "no history yet" is "no history".

## Consequences
Good: a new module or side appears with no code edit, and a missing one fails a check. Bad: a longer table (39 rows today); muted rows only where the completeness file is written (`sandbox`, `qa`, `stage`, `main`, base `Jenkinsfile`; KI-88); an RBAC test outside a module's three slowest is not in the email. Measured as sent, #235's tests on today's 39 rows (1,017 tests): 99.79 KiB before compaction, 97.35 with top 3 per side, 91.2 KiB kept (target 95 KiB, held by `check:email-size`; the 100 KiB limit is unchanged). Follow-ups: KI-87 (`detect-tests.sh` list), KI-88, KI-89.

## How to revert
Restore the grouping by name in `buildModuleAnalytics()` and remove `notInRun`; restore `SINGULAR_TO_CANONICAL_MODULE_NAME` in `deriveModuleFromFile()`; delete `SpecModules.ts`, `scripts/check-modules.ts`, `scripts/lib/specModules.ts` and the `check:modules` script; restore the per-side by-module block.

## Commit(s)
`9e1612c`
