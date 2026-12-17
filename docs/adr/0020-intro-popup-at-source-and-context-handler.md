# ADR 0020 — Ctrl K intro pop-up: handled at the source (`seen`) plus a context-level locator handler

> **Purpose:** Records why every saved login state carries the user in `kylas.keyboardShortcuts.seen`, why every test context also gets a Playwright locator handler for the Ctrl K intro, and how the intro's own tests opt out.
> **Read when:** Changing `src/utils/announcementPopup.ts`, the login paths in `src/auth/globalSetup.ts` / `src/auth/authManager.ts`, `src/auth/stateGuard.ts`, or the `introPopupGuard` fixture option; or writing the tests of the intro (KS11, KSR3).
> **Size budget:** 6k chars (hard cap 60k)
> **Last verified:** 2026-12-01 @ 61c40f0

## Status
Accepted — 2026-12-01 (owner decision). In the code; proven offline (`npm run check:fail-fast`); **not yet verified on QA**.

## Context
Kylas shows a "Do almost anything in Kylas with Ctrl K" intro (`div.shortcuts-intro-layer` > `div.shortcuts-intro[role=dialog]`) on every page until the user is in `kylas.keyboardShortcuts.seen` (browser-only, per user id; KI-78). The first fix dismissed it in the AuthManager logins and with one no-wait check in BasePage. QA run 46019807812 still failed 48 of 66 tests with `<div class="shortcuts-intro-layer"> intercepts pointer events`: globalSetup's own login (`establishRole`) never dismissed it, so every saved state lacked `seen` and every test context started with the pop-up pending, and the BasePage checks miss the raw `locator.click` calls in page objects.

## Decision
- **At the source:** every login path that saves a state ends with the user in `seen` (`ensureIntroSeen`): dismiss the pop-up if it shows (up to 8 s); if it did not show or the click did not mark it, write the user into `seen` directly, in the app's shape (numeric id, other keys kept). It throws only when the userId is unknown. `saveGuardedStorageState(..., { requireIntroSeen: true })` is the last check. Used by `establishRole`, `AuthManager._doLogin` and the UI re-login. `reauthenticatePage` (in-place, headless token) dismisses and refuses to save an unmarked page (old file kept).
- **Safety net:** `installIntroPopupGuard(context)` registers a locator handler (click "Maybe later") on every page of the context, new tabs included, for the contexts of `getContextForRole`, `getContextWithUsableSession` and the `adminContext` / `restrictedContext` fixtures. Same exactness as the BasePage guard (container class and exact title); any other overlay still fails by name.
- **BasePage guards stay** as they are.
- **Opt-out for the intro's own tests:** `test.use({ introPopupGuard: false })` (fixture option, default true), or `releaseIntroPopupGuard(context)`. Those tests build their context from a state with the `kylas.keyboardShortcuts` entry removed (that shows the intro every time) and use raw page calls for the intro itself, because the BasePage guards still dismiss it.

## Consequences
- A state can no longer start a context with the pop-up pending; the handler covers what slips through.
- The handler fires on any locator action, `locator.waitFor` and auto-waiting assertion (a `locator.waitFor` for the pop-up dismisses it first), but not on raw `page.keyboard.*`; keyboard tests rely on the clean state.
- The direct write depends on the app's key and shape. If Kylas changes them, the `requireIntroSeen` check (feature on the page, user not in `seen`) fails the login by name instead of letting tests fail far away.
- An environment without the feature gets a harmless unused key in its states.

## How to revert
Remove `ensureIntroSeen` calls (back to `dismissCtrlKAnnouncement(page, 8000)`), the `requireIntroSeen` options in `stateGuard.ts`, and the `installIntroPopupGuard` calls and `introPopupGuard` option in `authManager.ts` and `src/fixtures/index.ts`.

## Commit(s)
Uncommitted (2026-12-01).
