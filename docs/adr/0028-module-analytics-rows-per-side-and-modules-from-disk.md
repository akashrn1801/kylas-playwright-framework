# ADR 0028 — Module Analytics: one row per module and side, modules read from the disk, no module list

> **Purpose:** Records why the email's module table is built only from the run's report and the spec files on the disk, shows UI and RBAC as separate rows, and how it stays under the size target.
> **Read when:** You touch `buildModuleAnalytics()`, `deriveModuleFromFile()`, `SpecModules.ts` or `scripts/check-modules.ts`, add a module or a Field-Limit entity, or see a module missing from the email.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ 1ff9c9b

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

## Amendment 2026-12-09 — one row per module, sides as columns, navigation (owner-approved design)
1. **Rows:** one per module NAME with UI and RBAC side by side (columns Module | UI | RBAC | bar | Retries, Trend only when some module has a run to compare with); a Field-Limits suite stays its own row ("Companies — Field Limits"); "All modules" is the last row. History and baseline keys (`${type}:${name}`) are unchanged. Supersedes decision 1's "one row per module and side" and 4's "R rows" (the totals line says "S sides").
2. **Cells:** the first-time pass count, then chips in the order flaky, failed, skipped, on rerun, did not run, rerun-only; each chip counts the tests of one section (Flaky Tests, Failed Tests, Skipped Tests, Passed on rerun), so a chip's number is the number of cards behind its link. "On rerun" and "rerun-only" are the outcome chart's green; the legend lists only the chip types present. The muted "not in this run" rows become a "not run" cell per side (a muted row only when no side ran).
3. **Styles:** fixed rules in the head `<style>` block (`.am`, `.cp`, `.bar`), the bar hidden under 480 px; no inline-style bloat. Every bar is a table of cells (also an all-green one: Outlook desktop ignores a div's height) and `.am .bar td td{border:0}` keeps the row border off the bar cells.
4. **Navigation:** see REPORTING.md §9 and `check:email-links`.
5. **Size:** measured as sent. Today's 20 modules (1,017 tests): 91.2 KiB before this change, 96.1 KiB after. Build #235's real replay: 91.7 KiB before, 99.45 KiB after (limit 100). Parts, measured on the way: the module table about -4 KiB against 39 rows, anchors about +3, back links about +2.4, navigation bar and CSS about +2, group headers about +0.9, linked summary lines, legend and bar tables about +2, the changed-since block and shard line about +0.7. After the last additions Build #235 was 100.3 KiB (over the hard limit); one pass of trimming (shorter legend text, bar cells without classes, shorter anchor ids) brought it to 99.45. 100 KiB (Gmail's clip; recipients use Outlook) stays the hard limit in `check:email-size`; 95 KiB is a warning level only (owner decision 2026-12-09). If a later change passes 100 KiB on a real replay, raise the replay limit here with a note rather than dropping a feature.

## How to revert
Restore the grouping by name in `buildModuleAnalytics()` and remove `notInRun`; restore `SINGULAR_TO_CANONICAL_MODULE_NAME` in `deriveModuleFromFile()`; delete `SpecModules.ts`, `scripts/check-modules.ts`, `scripts/lib/specModules.ts` and the `check:modules` script; restore the per-side by-module block.

## Commit(s)
`9e1612c`
