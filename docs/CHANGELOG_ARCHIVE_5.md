# Changelog Archive 5

> **Purpose:** Verbatim changelog entries rotated out of `CHANGELOG.md` (Unreleased section) on 2026-12-03 to keep it under its budget after merging `origin/dev` into the session-window branch; continues [CHANGELOG_ARCHIVE_4.md](./CHANGELOG_ARCHIVE_4.md). Only link paths are adjusted to this folder.
> **Read when:** you need the full wording of a change dated 2026-11-26 (email alignment audit, tags fix, email #242 piece 1) that neither `CHANGELOG.md` nor the earlier archives list.
> **Size budget:** 20k chars (hard cap 60k)
> **Last verified:** 2026-12-03 @ 1516a43

Newest first, same format as [../CHANGELOG.md](../CHANGELOG.md). Three entries dated 2026-11-26, rotated on 2026-12-03.

- 2026-11-26 — fix(email, alignment audit): tiles equal height (desktop `height`, phones `min-height`), Rerun "Final result" numbers on one axis (note beneath the number), flaky/passed-on-rerun card meta columns fixed width (retries, risk, history) and the history and trace cells hidden on phones so titles keep their width, Rerun test table hides First run/Rerun on phones, Slowest Tests duration/trend columns fixed width, "All 1 module" plural (`modules-heading-plural`); `check:email-safety` allows `min-height` in the phone block; all email checks also pass under a ticking clock (aad153e)
- 2026-11-26 — fix(tags): `@regression` added to the 14 plain list/dashboard reads that were `@smoke`/`@prodSafe` only; the 18 formFields tests are on a temporary allowlist in `check:conventions` (KI-79, decide later) (aad153e)
- 2026-11-26 — fix(email, #242 piece 1): ONE Module Analytics table (every module, problem rows tinted with badges; the 3-row table is gone), Tests/Skip no longer hidden on phones, "N not selected" per module from `config/expected-test-counts.json` (Billing UI 4 of 6 = `--grep @regression` skips @smoke-only tests), Modules tile = table rows, Retries tile in tests, environment note below the verdict on a run with no failures, no "@prodSafe" in titles, even-row highlights no longer lost to the zebra rule, "no comparable earlier run" wording; invariants `all-modules-counts-visible`, `not-selected-explained`, `modules-tile-matches-table` with red samples (aad153e)
