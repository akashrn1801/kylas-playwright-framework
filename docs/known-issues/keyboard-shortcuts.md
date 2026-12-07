# Known Issues — Keyboard Shortcuts (open, moved out of the active list)

> **Purpose:** Open Kylas keyboard-shortcuts quirks that the shortcuts tests deliberately avoid, moved verbatim from `docs/KNOWN_ISSUES_ACTIVE.md` on 2026-12-02 to keep that file under its budget. IDs are unchanged and each is still tracked through the pointer in the active list.
> **Read when:** you touch `src/modules/shortcuts/`, `tests/ui/shortcuts/` or `tests/rbac/shortcuts/`, or a shortcuts test fails on one of the behaviours below. Design: [ADR 0021](../adr/0021-keyboard-shortcuts-module.md).
> **Size budget:** 6k chars (hard cap 60k)
> **Last verified:** 2026-12-07 @ 0853149

Entries are unchanged. Closing one: move a ≤15-line summary under it as resolved history and delete it from the pointer in `KNOWN_ISSUES_ACTIVE.md`. Unlike most files in this folder, these are NOT resolved.

### KI-80 — Keyboard shortcuts: six Kylas quirks the tests stay clear of (QA, 2026-12-01)
- **Status:** open, low (app behaviour, not reported to Kylas; no ticket) · **Since:** 2026-12-01 (exploration `~/shortcuts-explore/REPORT.md` section W, ids B3 B4 B6 B7 B8 B10; 3 of 3 runs each unless noted)
- **What:** B3 Single-key OFF also stops `/` and `?` (the switch says "C, G, J and E"). B4 "Enable keyboard shortcuts" OFF disables only the palette-key select; Single-key and scope controls look active (1 run). B6 `Shift+g` then `l` navigates, `G` then `L` does not. B7 the sheet filter matches labels only (`ctrl`, `G then` find nothing). B8 recent searches are case-sensitive (`SMITH`, `Smith`, `smith` = 3 entries). B10 Esc returns focus to `body` (not the opener) and Tab in the open palette goes to the Esc button (1 run).
- **How the tests stay clear:** KS10b asserts the observed behaviour of `/` and `?`, never the switch text; KS10a asserts keys, not the other controls' state; chords are lower-case only; KS7b filters by a label word; KS14 uses two distinct lower-case terms; no test asserts focus return or Tab order (KS2b only the palette input's focus on open).
- **Next check:** re-run the exploration probe on a new Kylas release; if a quirk is fixed or reported, move it to `known-issues/` and drop it here.

### KI-83 detail — env evidence moved from the active entry (QA 2026-12-07, staging run 2026-12-04)
- **QA shell 404s:** `/` served index bundles that 404 as `text/html` (blank page): 2026-12-07 05:13:22Z build 167060d5 (404), 05:13:48Z 56bedef7 (404), 05:14:04Z 167060d5 (404), 05:14:20Z clean; a third hash f82503ba later. Two backends on different deploys is a guess.
- **Staging start-up 429s:** bursts 11:54-11:55, 11:58, 12:19-12:25Z on `users/me`, `users/me/settings`, `users/me/permissions`, `tenants`, `entities/label` render ForbiddenHome (KS2b, KS5c, KS9, KS10a, KS10e, KS13a); `createLead` 429 (KS14, KSR2). Not a test problem.
