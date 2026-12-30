# Docs Index

> **Purpose:** One-line map of every document in this folder and when to open it.
> **Read when:** You do not know which doc answers your question.
> **Size budget:** 6k chars (hard cap 60k)
> **Last verified:** 2026-12-09 @ 6f13e59

| Doc | Purpose | Read when |
|---|---|---|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Modules, page objects, fixtures, auth, locks, sharding, CI flow | Learning how the framework fits together |
| [CONTRIBUTING_TESTS.md](./CONTRIBUTING_TESTS.md) | Adding tests or modules, touch / don't touch, Definition of Done, size policy | Before any test or module change |
| [PATTERNS.md](./PATTERNS.md) | Short numbered do/don't rules | Writing page-object or spec code |
| [RUNBOOK.md](./RUNBOOK.md) | Symptom → cause → first check for CI failures | A run failed |
| [CI_PIPELINES.md](./CI_PIPELINES.md) | Workflows, shard planner, formFields sequencing, secrets, timeouts | Touching CI, or judging what "green" covers |
| [REPORTING.md](./REPORTING.md) | Email, history ledger, error reports | Touching `src/notifications/` or debugging an email |
| [REPORTING_HISTORY.md](./REPORTING_HISTORY.md) | Reporting sections 4-5: run history ledger, suite drift and scope (moved out of REPORTING.md, unchanged) | Touching RunHistory.ts / syncHistory.ts or a drift banner |
| [REPORTING_EMAIL_REVIEWS.md](./REPORTING_EMAIL_REVIEWS.md) | Fix lists of the 2026-11 email reviews (builds #235, #239, #240), moved out of REPORTING.md unchanged | Asking why a counting or wording rule in the email exists |
| [KNOWN_ISSUES_ACTIVE.md](./KNOWN_ISSUES_ACTIVE.md) | Open issues only | Before investigating a flake or failure |
| [known-issues/README.md](./known-issues/README.md) | Resolved history by topic | Looking for how a past bug was fixed |
| [known-issues/watch-items.md](./known-issues/watch-items.md) | Open watch items moved out of the active list (unchanged text, IDs stable) | A KI id in the active list's pointer table |
| [known-issues/watch-items-2026-11.md](./known-issues/watch-items-2026-11.md) | The oldest open watch items (KI-34 to KI-07), rotated out of watch-items.md on 2026-12-09, text unchanged | A KI id in the active list's pointer table that is not in watch-items.md |
| [CHANGELOG_ARCHIVE.md](./CHANGELOG_ARCHIVE.md) | Older changelog entries, verbatim | You need the full wording of a change listed by theme in the changelog |
| [CHANGELOG_ARCHIVE_2.md](./CHANGELOG_ARCHIVE_2.md) | Changelog entries 2026-11-19 to 2026-11-20, verbatim | You need the full wording of a change from those days |
| [CHANGELOG_ARCHIVE_3.md](./CHANGELOG_ARCHIVE_3.md) | Changelog entries 2026-11-23 to 2026-11-25, verbatim | You need the full wording of a change from those days |
| [CHANGELOG_ARCHIVE_4.md](./CHANGELOG_ARCHIVE_4.md) | Changelog entries dated 2026-11-25 (second part), verbatim | You need the full wording of a change from that day |
| [CHANGELOG_ARCHIVE_5.md](./CHANGELOG_ARCHIVE_5.md) | Changelog entries dated 2026-11-26 (email alignment audit, tags fix, email #242 piece 1), verbatim | You need the full wording of one of those changes |
| [CHANGELOG_ARCHIVE_6.md](./CHANGELOG_ARCHIVE_6.md) | Changelog entries 2026-11-26 to 2026-12-01 (billing, email run times, Ctrl K pop-up, shortcuts piece 1), verbatim | You need the full wording of one of those changes |
| [CHANGELOG_ARCHIVE_7.md](./CHANGELOG_ARCHIVE_7.md) | Changelog entries 2026-11-16 to 2026-11-26 moved on 2026-12-07 out of archives 1 to 3, and the 2026-12-07 entries of CHANGELOG.md moved on 2026-12-18, verbatim | You need the full wording of one of those changes |
| [adr/README.md](./adr/README.md) | Architecture decision records | Asking why something is built this way |
| [BRANCH_STATUS.md](./BRANCH_STATUS.md) | Dated snapshot of the current branch: PR, CI result, follow-ups | Starting a session on a feature branch |
| [GLOSSARY.md](./GLOSSARY.md) | Terms and abbreviations | A term is unfamiliar |
| [BACKEND_CALL_AUDIT.md](./BACKEND_CALL_AUDIT.md) | Every backend call and what it did on 429, 5xx, timeout (ADR 0030 baseline) | Adding a request, a retry or a wait on the backend |

**Git and gh commands quoted in any doc** (RUNBOOK's `gh run view` and `git fetch`, PATTERNS P50's `git reflog`/`git stash list`/`git fetch`, the `Commit: unknown — see git log -S...` lines in `known-issues/`, README's workflow commands) are for the human operator. Claude Code and every agent never run a `git` or `gh` command, read-only ones included: they ask the user to run it and paste the output.

Outside this folder: [../README.md](../README.md) (onboarding), [../CLAUDE.md](../CLAUDE.md) (router and rules), [../CHANGELOG.md](../CHANGELOG.md), [../.claude/AGENT_DELEGATION_GUIDE.md](../.claude/AGENT_DELEGATION_GUIDE.md).
