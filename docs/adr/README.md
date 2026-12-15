# Architecture Decision Records — index

> **Purpose:** Index of ADRs and the template to write a new one.
> **Read when:** You made or reversed a design decision (Definition of Done step 4).
> **Size budget:** 8k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ 6f13e59

One page per decision, max about 3.5k chars. Never edit an accepted ADR's decision silently: add a new ADR and mark the old one Superseded.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-dedicated-custom-fields.md) | Dedicated custom field per consumer | Accepted |
| [0002](0002-formfields-carve-out-from-sharding.md) | formFields carved out of count-based sharding | Accepted |
| [0003](0003-file-atomic-shard-planner.md) | File-atomic shard planner | Accepted |
| [0004](0004-design-b-rbac-split.md) | UI file admin-only, RBAC file holds restricted tests | Accepted |
| [0005](0005-heartbeat-based-lock.md) | Heartbeat + FIFO cross-process lock | Accepted |
| [0006](0006-serial-sub-blocks.md) | Serial mode per sub-block | Accepted |
| [0007](0007-sequence-formfields-after-core.md) | formFields runs after core shards | Accepted |
| [0008](0008-error-page-recovery.md) | Error-page recovery at call sites (+ proposed centralization) | Accepted / Proposed |
| [0009](0009-field-config-reset-and-account-lock.md) | Post-run dedicated-field reset + per-account workflow lock | Accepted (partly run) |
| [0010](0010-incomplete-run-handling-and-bounded-install.md) | Incomplete runs never green; bounded browser install | Accepted (partly run) |
| [0011](0011-react-select-menu-closed-contract.md) | A react-select pick must end with its menu verified closed | Accepted (partly run) |
| [0012](0012-jenkins-sharded-runs-locks-and-guard.md) | Jenkins shards like its GitHub twin; account locks and a collision guard | Accepted (partly run) |
| [0013](0013-api-set-up-opt-in-cleanup-and-generic-share-rules.md) | API set-up for Lead tests, opt-in cleanup fixtures, generic share-rule support | Accepted |
| [0014](0014-definitive-errors-and-ready-signals.md) | Definitive errors are not retried; interact only on a real ready signal | Accepted |
| [0015](0015-skip-passed-formfields-on-rerun-and-rerun-shard.md) | A re-run skips formFields jobs that already passed (sandbox first); rerun shard design | Proposed (step 1 in sandbox.yml, not yet run) |
| [0016](0016-first-attempt-hardening-framework-wide.md) | First-attempt hardening: measure first, real ready signals, no hidden retries | Proposed (B0 done; batches add decisions) |
| [0017](0017-check-before-retry-no-double-submit.md) | Check before retry, never double-submit (B4) | Accepted |
| [0018](0018-outcome-donut-png.md) | The outcome donut is a PNG made in-process, no dependency | Accepted |
| [0019](0019-capacity-gate-before-any-test.md) | Capacity gate: read the limits once before any test, stop at 0 records left | Accepted |
| [0020](0020-intro-popup-at-source-and-context-handler.md) | Ctrl K intro pop-up: `seen` in every saved state plus a context-level locator handler | Accepted |
| [0021](0021-keyboard-shortcuts-module.md) | Keyboard shortcuts module: auto-detection, clean-state contexts, absence proofs, a lead per test | Accepted |
| [0022](0022-ci-session-window-renew-guard-and-state-replace.md) | CI starts on a session that lasts the run: renew in qa/stage (480 min), opt-in guard, a rejected state is replaced not unlinked | Accepted (written, not yet run in CI) |
| [0023](0023-shortcuts-tests-run-as-their-own-ci-stage.md) | Shortcuts tests run as their own CI stage, carved out of the core shards | Accepted |
| [0024](0024-shortcuts-bounded-429-recovery-exception-to-no-retries.md) | Shortcuts tests: a bounded recovery from start-up 429s, the one exception to "no retries" | Accepted |
| [0025](0025-hardening-evidence-2026-11.md) | Evidence moved from ADR 0016: CO12 quotation card, session-expiry buffer | Accepted (evidence) |
| [0026](0026-hardening-evidence-2026-11-b2-b3.md) | Evidence moved from ADR 0016: B2 lock/action budgets, B3 armed waits | Accepted (evidence) |
| [0027](0027-adr-0017-amendments-evidence.md) | Evidence moved from ADR 0017: CallLogs permission retry removed, one token refresher per role | Accepted (evidence) |
| [0028](0028-module-analytics-rows-per-side-and-modules-from-disk.md) | Module Analytics: one row per module and side, modules read from the spec files on the disk, no module list | Accepted |
| [0029](0029-exact-menu-and-bulk-bar-assertions-and-the-setup-folder.md) | Exact menu and bulk-bar assertions in `BasePage`; `setup/` groups the modules of Setup pages (Billing) | Accepted |
| [0030](0030-transient-retry-policy-and-load-shaping.md) | One transient-retry policy (what is repeated, what never), environment-pressure counts, login stagger, duration weights |

## Template
```
# ADR NNNN — <title>
(header block: Purpose / Read when / Size budget / Last verified)
## Status        Accepted | Superseded by NNNN | Proposed — <date>
## Context       the forces and evidence, citing real files
## Decision      what was chosen
## Consequences  good and bad, including what it costs
## How to revert exact steps
## Commit(s)     hashes
```
