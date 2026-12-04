# CLAUDE.md — Router

> **Purpose:** The only file loaded into every session: standing rules, key commands, a "task → read this" table, and the Definition of Done. Everything else is read on demand.
> **Read when:** always (it is auto-loaded). Keep it a router — detail belongs in `docs/`.
> **Size budget:** 10k chars (hard cap 60k)
> **Last verified:** 2026-11-26 @ aad153e

Playwright + TypeScript E2E suite for Kylas Sales CRM (UI + RBAC, per-env CI). Branches: `feature/* → dev → qa → stage → prod → main` (+ `sandbox` pre-PR). Claude Code and every agent never run any `git` or `gh` command, read-only ones included (`status`, `log`, `diff`, `gh pr list`); this is enforced by `Bash(git *)` / `Bash(gh *)` deny rules in `.claude/settings.json`. Ask the user for any git information needed. Project scripts that call git internally (e.g. `npm run check:docs`) still run.

## Orientation (from files and git, 2026-10-27; re-verify)

- **What:** regression suite for Kylas Sales CRM per env (`ENV=qa|staging|prod`). Each module has a UI spec (admin) and an RBAC spec (restricted user). Output: Playwright/Allure reports, a failure-labelled email, run history on `ci/reporting-history`.
- **Stack:** Node >=20, strict TypeScript, `@playwright/test` ^1.60 (chromium only in CI). Setup: `npm install`, `npx playwright install chromium`, `.env` with `<QA|STAGING|PROD>_APP_URL/_API_BASE_URL/_ADMIN_*/_RESTRICTED_*` (`.env.example` is obsolete; never print `.env`).
- **Layout:** `src/core/BasePage.ts` helpers · `src/modules/<m>/` page objects · `src/data/factories/` · `src/auth/` · `src/notifications/` email + classifier · `tests/ui/`, `tests/rbac/` · `scripts/` · `.github/workflows/`.
- **Flow:** globalSetup logs in and caches sessions, tests create fresh data and capture IDs, sharded CI, merge-and-report, field-config reset, email + history.
- **Current branch status:** [docs/BRANCH_STATUS.md](docs/BRANCH_STATUS.md) (read at session start; dated snapshot).

## Task → read this (do not read more than the row says)

| If you are… | Read |
|---|---|
| adding/changing a test in an existing module | [docs/CONTRIBUTING_TESTS.md](docs/CONTRIBUTING_TESTS.md) §A, then [docs/PATTERNS.md](docs/PATTERNS.md) |
| adding a new module / a shared-account-config feature | [docs/CONTRIBUTING_TESTS.md](docs/CONTRIBUTING_TESTS.md) §B / §C, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/adr/](docs/adr/README.md) |
| triaging a CI/test failure | [docs/RUNBOOK.md](docs/RUNBOOK.md) → [docs/KNOWN_ISSUES_ACTIVE.md](docs/KNOWN_ISSUES_ACTIVE.md) |
| touching workflows, sharding, locks | [docs/CI_PIPELINES.md](docs/CI_PIPELINES.md), [docs/known-issues/sharding-and-locks.md](docs/known-issues/sharding-and-locks.md) |
| touching the email / run history | [docs/REPORTING.md](docs/REPORTING.md) |
| needing structure / how it fits together | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| asking "has this broken before?" | [docs/known-issues/README.md](docs/known-issues/README.md) (topic index) |
| asking "why was it built this way?" | [docs/adr/README.md](docs/adr/README.md) |
| unsure what a term means | [docs/GLOSSARY.md](docs/GLOSSARY.md) |
| suspecting a real Kylas product bug | kept outside the repo (not tracked; no link) |
| delegating to a subagent (13 in `.claude/agents/`) | [.claude/AGENT_DELEGATION_GUIDE.md](.claude/AGENT_DELEGATION_GUIDE.md) |
| onboarding a human / setup / git workflow | [README.md](README.md) |

## Key commands

`npx tsc --noEmit` · `npm run lint` · `npm run check:conventions` · `npm run check:rerun` · `npm run check:build235` / `check:build239` / `check:build240` (email replays of real builds) · `npm run check:scenarios` (reporting scenario matrix; writes the condition → email → good/not-good table with `-- --out ~/build239-render/scenarios`) · `npm run check:email-units` (pure helper checks) · `npm run check:app-time` · `npm run check:failed-write-tracker` (which failed API calls count as a rejected save) · `npm run check:user-display-name` (a role's display name: file, else API, else throws) · `npm run check:email-size` (email under Gmail's 100 KB) · `npm run check:donut` (the outcome donut and its fallback) · `npm run check:email-safety` · `npm run check:email-preview` · `npm run email:screens` / `email:preview` (email review tools, see docs/REPORTING.md) · `npm run check:fail-fast` · `npm run check:test-counts` (baseline: `npm run generate:test-counts`) · `npm run docs:refresh` · `npm run check:docs` · `ENV=qa npx playwright test <path> --project=chromium --workers=1` · `npm run new:module`. Use `npx playwright test <paths> <flags>` — not `npm run test:<module> -- <flags>` (args attach to the trailing `npm run notify`).

**Verification runs stop at the first failure:** always `--max-failures=1 --retries=0` (max 4 workers). If anything fails, for any reason, stop; find the root cause from the trace (a 429 during a failing step is reported with that step, not dismissed); fix; then re-run. Never let a run continue past a failure.

Before removing any sleep, follow the Sleep removal checklist in docs/PATTERNS.md.

## Conventions

Import `test`/`expect` from `src/fixtures/index.ts` (never `@playwright/test`; sole exception `login.spec.ts`) · factories, never hardcoded data · locators only in page objects, which extend `BasePage` (10-section order) · `logger.*`, never `console.log` · every test has `@smoke`/`@regression`/`@prodSafe` (`@prodSafe` = read-only) · `test.setTimeout(480000)` on create/edit tests · no `any` (ESLint error, blocked pre-commit) · no `waitForTimeout()` (blocked pre-commit/pre-push) · commits `feat:`/`fix:`/`chore:`/`ci:`/`refactor:`/`docs:`.

## The 25 standing rules (apply to every change)

1. **Reuse before building** — check BasePage helpers/Lead–Contact patterns first; new generic logic goes in BasePage once.
2. **No unbounded click/fill/waitFor** — bounded timeout plus retry or fail fast (the React "click registers, nothing happens" race).
3. **Raw `expect()` in module files → `withSessionExpiryRecovery()`.** Every time.
4. **No hardcoded dropdown options/indexes/counts** — read options live.
5. **Fresh data for isolation** — RBAC/permission tests create their own record; never a random pre-existing one.
6. **Locators on internal field names, never display labels.**
7. **Presence-check anything env-conditional** (custom fields, flags); skip with a log line, never throw.
8. **One pass proves nothing** — re-run 3–5× in isolation before "fixed".
9. **Ripple-check shared code** — grep every consumer; change must be additive.
10. **No symptom patch without confirmed root cause**; if unreproducible, label it "hardened, root cause not confirmed".
11. **Unrelated bug found → stop and report**; neither fix nor ignore silently.
12. **Live evidence over assumption**; old conclusions decay.
13. **No `git`/`gh` commands (read-only included, denied in `.claude/settings.json`; ask the user for output); no commits/pushes/merges.**
14. **Docs carry real evidence** (error text, IDs, counts) — and follow the Definition of Done below.
15. **ID capture uses a versioned `/v1/<module>/` path**, excludes `/reports/`, never a bare substring.
16. **Session expiry has several symptoms** (`/signIn`, "Forbidden" page, silent `waitForResponse` timeout) — use `isSessionExpiryPage()` and `armResponseWaitWithRecovery()`; extend the combinators, don't add a 6th mechanism.
17. **"Unique today" is not unique tomorrow** — narrowest reliable scope.
18. **Fix a bug class everywhere** (grep) and record deliberate leftovers in the active-issues file.
19. **Retry budgets sized per environment from measured latency**; exhaustion fails loudly, never guesses.
20. **Environment-scoping conclusions decay** — re-verify "qa-only"/"small dataset" claims.
21. **A clean local run doesn't disprove a load-dependent flake** — defensive hardening, labeled.
22. **Never log a sensitive field's raw value** (`password|token|secret|api key`) — redact.
23. **CI differs per branch** — check which pipeline actually protects the change ([docs/CI_PIPELINES.md](docs/CI_PIPELINES.md)).
24. **Reports/logs are overwritten by later runs** — copy evidence before re-running.
25. **Verify git state (`reflog`, `stash list`, `fetch`) before concluding work is lost.**

Full mechanics for each rule are in [docs/PATTERNS.md](docs/PATTERNS.md); ripple/session-expiry/lock history in [docs/known-issues/](docs/known-issues/README.md).

## Definition of Done — a task is not done until all six are true

1. `npm run docs:refresh` run — test counts, module table, tag counts, shard plan and the CI matrix are regenerated from the real repo (never type them; `npm run generate:test-counts` first if the suite changed).
2. One line added to [CHANGELOG.md](CHANGELOG.md) (newest first).
3. Issue found → entry in [docs/KNOWN_ISSUES_ACTIVE.md](docs/KNOWN_ISSUES_ACTIVE.md). Issue closed → ≤15-line summary moved to its `docs/known-issues/<topic>.md` and the active entry deleted.
4. Design decision made or reversed → ADR added or updated in `docs/adr/`.
5. `Last verified` updated on every doc you touched (date + the short HEAD hash; ask the user to run `git rev-parse --short HEAD` and paste it).
6. `npm run check:docs` passes (add `-- --live` before a PR).

Size policy (why this file stays small): every doc has a size budget; the full policy and the incident template are in [docs/CONTRIBUTING_TESTS.md](docs/CONTRIBUTING_TESTS.md#size-policy). Never `@`-import a large file here — imports load into every session.
