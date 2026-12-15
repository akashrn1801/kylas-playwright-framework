# ADR 0021 — Keyboard shortcuts module: auto-detection, clean-state contexts, absence proofs, a lead per test

> **Purpose:** Records how the Keyboard shortcuts tests (`tests/ui/shortcuts/`, `tests/rbac/shortcuts/`) decide to run, isolate their state, prove "nothing happened", and get their data.
> **Read when:** Adding or changing a shortcuts test, `src/modules/shortcuts/`, or `config.shortcuts`; or wondering why a shortcuts spec shows as skipped.
> **Size budget:** 6k chars (hard cap 60k)
> **Last verified:** 2026-12-02 @ 92e710a

## Status
Accepted — 2026-12-02 (owner decision, built over pieces 1 to 5). Proven on QA through piece 4 (UI spec 49 of 49); the KS11 and RBAC tests of piece 5 are listed in the CHANGELOG with their QA result.

## Context
Kylas added a command palette (Ctrl K), a "?" sheet with settings, g/c chords and an intro dialog. The feature is not on every environment, keys are dropped before the page header is ready, preferences live in the browser's localStorage, and the Records search depends on a search index that lags (KI-43).

## Decision
- **Auto-detection, not a per-environment switch.** `config.shortcuts.mode` is `auto`; a `beforeAll` probe opens the Home page once per worker and looks for the header palette-key hint (`button.global-search__palette`, up to 10 s). Absent: every test skips with a reason (standing rule 7). A page that does not load FAILS. `SHORTCUTS_FEATURE=on|off` overrides.
- **Clean-state contexts.** The saved states carry the user in `seen` (ADR 0020), so a test of the intro builds its own context IN MEMORY from the saved state with the `kylas.keyboardShortcuts` entry removed (`newContextWithoutShortcutsEntry`), with `introPopupGuard: false` and raw page calls only. The state file is never edited. The settings tests change preferences in their own context and a describe-level guard proves the saved value is unchanged.
- **Absence proofs.** "The key did nothing" is shown with a MutationObserver recorder (palette and sheet appearances; the intro's insertions), a main-frame navigation recorder, or both, plus a positive control that proves the recorder works (a real key then does appear or navigate).
- **A lead per test.** Tests that search records create their leads by API with a run token in the name (`shortcutsToken`), wait until the palette's own search (`POST /v1/search/global-search`) returns them, and delete them in `finally` with the admin API, whatever the test did.
- **The palette is not filtered by role.** Its pages, actions and the sheet are the same for both users (report D3/D4); only the data differs. RBAC tests therefore cover the chords, the Records search (own lead found, admin-owned lead not) and the restricted user's intro, not a role-specific palette.

## Consequences
- A deployment without the feature is skipped, not failed; a changed hint selector shows as a skipped spec, not a green one (check the "skipped" count).
- Tests built on the clean-state helper depend on the saved state's cookies and session; an expired session fails by name, because those pages are not registered for recovery.
- `.github/scripts/detect-tests.sh` maps `src/modules/shortcuts` to `tests/ui/shortcuts/` only (like billing); the RBAC spec runs through a full regression or its own path.

- The CI job layout for these specs (a separate stage after the core shards) is [ADR 0023](./0023-shortcuts-tests-run-as-their-own-ci-stage.md).

## How to revert
Delete `tests/ui/shortcuts/`, `tests/rbac/shortcuts/`, `src/modules/shortcuts/`, `config.shortcuts`, and the shortcuts lines of `config/expected-test-counts.json` and `package.json`.

## Commit(s)
Pieces 1 to 4: 1e84c94, 3065396, f586c85, 730a4ec, 92e710a. Piece 5: uncommitted (2026-12-02).
