# ADR 0029 — Exact menu and bulk-bar assertions in BasePage, and `setup/` as a grouping folder for Setup-page modules

> **Purpose:** Records why row menus, detail menus and bulk bars are asserted as exact lists by shared `BasePage` helpers, why the keyboard is guarded, and why Billing now lives under `setup/` while its module label stays "Billing".
> **Read when:** You assert a menu or bulk bar, type with the keyboard in a page object, add a module for another Setup page, or touch `deriveModuleFromFile()`, `moduleDirNames()` or `detect-tests.sh`.
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ ddfa037

## Status
Accepted — 2026-12-09 (owner decisions). Implemented on this branch; proved on staging 2026-12-08/09 (Batch 1 21/21, groups 3/3 or more) and offline (`c2proof`-style mutation proofs, `check:email-units` 46/46, `check:modules`, `check:scenarios`, `detect-tests.sh` on a Billing-only change).

## Context
A live survey of staging (2026-12-08, admin and restricted user) showed menus and bulk bars that tests only checked for one item (the old Leads bulk check passed without "Run Campaign"). Global shortcut chords also fire when typing has no focused field (`g`, `d`), and "Add"/bulk-bar content renders in steps (the Contacts bulk bar showed 3 of 6 buttons for about a second). Billing was the only module for a Setup page, in its own top-level folders.

## Decision
- `BasePage` owns `readRowMenuItems`, `assertRowMenuExact`, `assertBulkBarExact` (waits for the bar to be visible, then polls to the exact list), `assertBulkBarForRow` (tick at the box's own position, read, untick) and `assertListRowMenuAndBulkBar` (Companies, Contacts, Deals share one list structure); page objects add only locators and expected lists. `typeIntoFocusedField` refuses to type unless an editable element has the focus.
- Read-only shares assert the exact detail menu, row menu and bulk bar observed live (a read-only company share offers Add Contact, Add Deal and Clone: expected).
- Modules for Setup pages live under a grouping folder: `src/modules/setup/<module>/`, `tests/{ui,rbac}/setup/<module>/`. `setup` is never a module name: `deriveModuleFromFile` and `moduleDirNames` read the folder inside it, `specModules`/`check-scenarios` and `detect-tests.sh` do the same (a Billing change selects `tests/{ui,rbac}/setup/billing/`). `SetupAccessPage` is the one place that reads Forbidden / Not Found / loaded for a `/setup` path.

## Consequences
Good: a new or removed menu item fails by name; one implementation for every module; Billing keeps its report row. Cost: a new Setup module must sit in `setup/<module>/` (otherwise it is labelled "Setup"); no Setup page other than Billing has tests yet (Teams, Users, Profiles, Pipelines, Field config and others are deferred).

## How to revert
Move the folders back, restore the `(?:setup\/)?` parts of the three regexes and the `setup` branch of `moduleDirNames()`, the `setup/` branch of `extract_module()` in `detect-tests.sh`, and the imports.

## Commit(s)
Group C2 (helpers), the module groups, and the Billing move are separate commits; hashes after the commit.
