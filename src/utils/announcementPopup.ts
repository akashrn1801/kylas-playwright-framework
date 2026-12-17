import { BrowserContext, Locator, Page } from '@playwright/test';
import { logger } from './logger';

/**
 * The Kylas "Keyboard shortcuts" announcement (2026-11-27, dev smoke run 45807808557: 15 of 51 failed with "a modal or
 * overlay is open over the page ('Do almost anything in Kylas with Ctrl K')"). Probed live on QA for admin and restricted:
 * `div.shortcuts-intro[role=dialog]` (aria-labelledby `shortcuts-intro-title`) with Try it now / See all shortcuts /
 * Maybe later / Shortcut settings; no close X, no "don't show again". It shows on every page load and navigation until
 * "Maybe later" is clicked, which stores `kylas.keyboardShortcuts = {"seen":[<userId>]}` in the browser (carried by
 * storageState, not saved on the server: a brand-new login shows it again).
 *
 * Only this exact pop-up is touched: the container class AND the exact title must match. Any other overlay, including
 * the plan-upgrade modal, is left alone and still fails by name (BasePage.findBlockingOverlay).
 *
 * Qa run 46019807812 (48 of 66 failures): the states saved by globalSetup's own login carried no `seen`, so every test
 * context started with the pop-up pending, and the BasePage guards (one presence check before a BasePage click) missed it
 * for the raw `locator.click` calls in page objects. Two layers now close that: (1) every login path that saves a state
 * dismisses the pop-up and refuses to save a state without the user in `seen` (`introSeenProblem`, enforced by
 * stateGuard's `requireIntroSeen`); (2) every test context gets `installIntroPopupGuard` (a Playwright locator handler on
 * every page of the context, incl. new tabs) as a safety net. The BasePage guards stay as they are.
 */
export const INTRO_SEEN_KEY = 'kylas.keyboardShortcuts';
const HEADER_PALETTE_BUTTON = 'button.global-search__palette';
export const CTRL_K_POPUP_TITLE = 'Do almost anything in Kylas with Ctrl K';
const POPUP = '[role="dialog"].shortcuts-intro';
const LATER_BUTTON = `${POPUP} .shortcuts-intro__later`;

/** True when the Ctrl K pop-up is visible right now (title checked exactly). Never waits, never throws. */
export async function isCtrlKAnnouncementOpen(page: Page): Promise<boolean> {
  try {
    return await page.evaluate(
      ({ selector, title }) => {
        const box = document.querySelector(selector);
        if (!box) return false;
        const r = box.getBoundingClientRect();
        const st = getComputedStyle(box);
        if (r.width <= 0 || r.height <= 0 || st.visibility === 'hidden' || st.display === 'none') return false;
        const heading = document.getElementById(box.getAttribute('aria-labelledby') || '') ?? box.querySelector('h1, h2, h3, h4, [role="heading"]');
        return (heading?.textContent || '').replace(/\s+/g, ' ').trim() === title;
      },
      { selector: POPUP, title: CTRL_K_POPUP_TITLE }
    );
  } catch {
    return false;
  }
}

/**
 * Clicks "Maybe later" once on the Ctrl K pop-up if it is open. `waitMs` 0 (the page-ready guard) is a single presence
 * check with no waiting, so a page without the pop-up pays no timeout; the login passes a bound because the pop-up shows a few
 * seconds after the first page loads. Returns true when it was dismissed. Never throws.
 */
export async function dismissCtrlKAnnouncement(page: Page, waitMs = 0): Promise<boolean> {
  try {
    if (waitMs > 0) await page.locator(POPUP).first().waitFor({ state: 'visible', timeout: waitMs }).catch(() => undefined);
    if (!(await isCtrlKAnnouncementOpen(page))) return false;
    await page.locator(LATER_BUTTON).first().click({ timeout: 3000 });
    await page.locator(POPUP).first().waitFor({ state: 'hidden', timeout: 3000 });
    logger.info('Dismissed the Ctrl K announcement pop-up');
    return true;
  } catch {
    return false;
  }
}

export interface IntroSeenReadout {
  /** The app header's palette-key button is on the page: the Keyboard shortcuts feature exists on this environment. */
  featurePresent: boolean;
  userId: string | null;
  /** `kylas.keyboardShortcuts.seen` holds this user's id. */
  seen: boolean;
}

/** Reads, from the page's own localStorage (what a saved storageState will hold), whether the intro is marked seen for the signed-in user. */
export async function readIntroSeen(page: Page): Promise<IntroSeenReadout> {
  return page.evaluate(
    ({ key, hint }) => {
      const button = document.querySelector(hint);
      const featurePresent = !!button && button.getBoundingClientRect().width > 0;
      const userId = window.localStorage.getItem('userId');
      let seen = false;
      try {
        const parsed = JSON.parse(window.localStorage.getItem(key) ?? 'null') as { seen?: unknown } | null;
        seen = !!userId && Array.isArray(parsed?.seen) && (parsed.seen as unknown[]).some((id) => String(id) === userId);
      } catch {
        /* unreadable value: not seen */
      }
      return { featurePresent, userId, seen };
    },
    { key: INTRO_SEEN_KEY, hint: HEADER_PALETTE_BUTTON }
  );
}

/**
 * Why a state must NOT be saved yet, or null when it may be: the feature is on the page but the user is not in `seen`
 * (the pop-up was not dismissed, so every context built from this state would show it again). An environment without
 * the feature (no header palette button) is skipped, never failed (standing rule 7).
 */
export function introSeenProblem(readout: IntroSeenReadout): string | null {
  if (!readout.featurePresent || readout.seen) return null;
  return `the Ctrl K intro pop-up was not dismissed: ${INTRO_SEEN_KEY} does not hold user ${readout.userId ?? '(no userId)'} in "seen", so every context built from this state would show it again`;
}

/**
 * The login paths that save a state call this before the save: dismisses the pop-up if it shows (up to `waitMs`, it shows a
 * few seconds after the first page load) and, when the user is still not in `seen` (the pop-up did not show in time, or
 * the click did not mark it), writes the user into `kylas.keyboardShortcuts.seen` directly, in the value shape the app
 * writes (`{"seen":[<userId>], ...}`: existing keys such as the user's preferences are kept, the id is a number). Throws
 * only when the userId cannot be determined. The write is logged: a state that needed it says so.
 */
export async function ensureIntroSeen(page: Page, label: string, waitMs = 8000): Promise<void> {
  if ((await readIntroSeen(page)).seen) return; // already marked: the pop-up cannot show, nothing to wait for
  await dismissCtrlKAnnouncement(page, waitMs);
  const before = await readIntroSeen(page);
  if (before.seen) return;
  if (!before.userId) {
    throw new Error(`[auth] Cannot mark the Ctrl K intro as seen for ${label}: localStorage has no userId, so the state would start every context with the pop-up pending`);
  }
  await page.evaluate(
    ({ key, userId }) => {
      let current: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
      } catch {
        /* unreadable value: replaced by a valid one */
      }
      const id = Number.isFinite(Number(userId)) ? Number(userId) : userId;
      const seen = Array.isArray(current.seen) ? (current.seen as unknown[]) : [];
      if (!seen.some((existing) => String(existing) === userId)) seen.push(id);
      window.localStorage.setItem(key, JSON.stringify({ ...current, seen }));
    },
    { key: INTRO_SEEN_KEY, userId: before.userId }
  );
  if (!(await readIntroSeen(page)).seen) {
    throw new Error(`[auth] The Ctrl K intro could not be marked as seen for ${label} (user ${before.userId}): ${INTRO_SEEN_KEY} is unchanged`);
  }
  logger.warn(`The Ctrl K pop-up did not show within ${waitMs / 1000} s for ${label}: wrote user ${before.userId} into ${INTRO_SEEN_KEY}.seen directly`);
}

interface IntroGuard {
  released: boolean;
  /** Per page: the overlay locator and the registration (Playwright only removes a handler whose registration has finished). */
  handlers: Map<Page, { overlay: Locator; registered: Promise<void> }>;
}
const introGuards = new WeakMap<BrowserContext, IntroGuard>();

/**
 * Safety net for every page of `context`, new tabs and `context.newPage()` included: a Playwright locator handler that
 * clicks "Maybe later" whenever the Ctrl K intro blocks an action (any locator action or auto-waiting assertion). Same
 * exactness as the BasePage guard: the container class AND the exact title. It does not cover raw `page.keyboard.*`
 * calls (no actionability check runs), so states must still be saved with `seen` (see the header comment).
 * Idempotent per context. `releaseIntroPopupGuard` is the explicit opt-out for the tests of the pop-up itself.
 */
export function installIntroPopupGuard(context: BrowserContext): void {
  if (introGuards.has(context)) return;
  const guard: IntroGuard = { released: false, handlers: new Map() };
  introGuards.set(context, guard);
  const attach = (page: Page): void => {
    if (guard.released) return;
    const overlay = page.locator(POPUP).filter({ hasText: CTRL_K_POPUP_TITLE });
    const registered = page.addLocatorHandler(overlay, async (dialog: Locator) => {
      try {
        await dialog.locator('.shortcuts-intro__later').click({ timeout: 3000 });
      } catch (error) {
        throw new Error(`Ctrl K pop-up safety net could not click "Maybe later": ${String(error).slice(0, 200)}`);
      }
      logger.info('Dismissed the Ctrl K announcement pop-up (context safety net)');
    });
    guard.handlers.set(page, { overlay, registered: registered.catch(() => undefined) });
  };
  for (const page of context.pages()) attach(page);
  context.on('page', attach);
}

/** Explicit opt-out: removes the handlers from every page of `context` and stops new pages from getting one. */
export async function releaseIntroPopupGuard(context: BrowserContext): Promise<void> {
  const guard = introGuards.get(context);
  if (!guard || guard.released) return;
  guard.released = true;
  for (const [page, { overlay, registered }] of guard.handlers) {
    await registered;
    await page.removeLocatorHandler(overlay).catch(() => undefined);
  }
  guard.handlers.clear();
}
