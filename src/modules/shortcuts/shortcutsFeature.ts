import { Page, errors } from '@playwright/test';
import { config, ShortcutsMode } from '../../../config/config';
import { logger } from '../../utils/logger';

// WHY this file (2026-12-01, piece 1b): the Keyboard shortcuts feature was found on QA only. A per-environment true/false in
// the config goes stale the day it is deployed elsewhere, so the tests find out at run time. The probe cannot prove an
// ABSENCE positively, so it is built to never mistake a broken page for "not deployed":
//   1. the app must be loaded: the header search box (`[data-testid="global-search-box"]`, the app's own older global search,
//      present with or without the feature) must become visible. If it never does the page is broken and the probe THROWS.
//   2. only then is the feature's own hint, `button.global-search__palette`, waited for, once, for FEATURE_HINT_WAIT_MS.
//      Seen: it appears within about 10 ms of the search box on QA, 0.3 to 0.5 s after navigation (report section Z1).
//      Still absent after the wait means "not deployed"; any error other than that timeout is rethrown, never read as absent.
// UNVERIFIED: that the search box has the same data-testid where the feature is not deployed (staging and prod were not probed).

export const SHORTCUTS_NOT_DEPLOYED_REASON = 'Keyboard shortcuts not deployed on this environment';

/**
 * The one bounded wait for the feature's hint after the app has loaded. Absence cannot be proven positively: all a probe can say is
 * "not there after N seconds". On QA the hint shows up within about 10 ms of the search box, so a present feature ends this wait at
 * once; the wait is only ever paid in full by an environment WITHOUT the feature, once per worker. That is why it is long (10 s):
 * a slow environment under load must not be read as "not deployed" and silently skip the suite.
 */
export const FEATURE_HINT_WAIT_MS = 10000;

const SEARCH_BOX = '[data-testid="global-search-box"]';
const PALETTE_HINT = 'button.global-search__palette';

export interface FeatureWaits {
  appLoadedMs: number;
  hintMs: number;
}

export interface ShortcutsDecision {
  run: boolean;
  /** The skip reason when `run` is false. */
  reason: string | null;
  how: 'forced' | 'detected';
}

/** True when the feature's header hint is on the page; false when it is not after the bounded wait; throws when the app did not load. */
export async function detectShortcutsFeature(
  page: Page,
  waits: FeatureWaits = { appLoadedMs: config.timeouts.navigation, hintMs: FEATURE_HINT_WAIT_MS }
): Promise<boolean> {
  try {
    await page.locator(SEARCH_BOX).waitFor({ state: 'visible', timeout: waits.appLoadedMs });
  } catch (error) {
    throw new Error(
      `[shortcuts] The app did not load: the header search box (${SEARCH_BOX}) was not visible within ${waits.appLoadedMs / 1000} s ` +
        `(page ${new URL(page.url()).pathname}). That is a broken page, not an environment without the feature, so the run fails instead of skipping. ` +
        String(error).split('\n')[0]
    );
  }
  try {
    await page.locator(PALETTE_HINT).waitFor({ state: 'visible', timeout: waits.hintMs });
    return true;
  } catch (error) {
    if (error instanceof errors.TimeoutError) return false;
    throw error;
  }
}

/**
 * Whether the Keyboard shortcuts tests run. 'on' and 'off' decide without the probe (forcing); 'auto' runs `probe` and logs one
 * line `[shortcuts] feature detected: yes|no`. A probe that throws (a broken page) propagates: it fails, never skips.
 */
export async function decideShortcutsRun(mode: ShortcutsMode, probe: () => Promise<boolean>): Promise<ShortcutsDecision> {
  if (mode === 'on') {
    logger.info('[shortcuts] feature forced on (SHORTCUTS_FEATURE / config.shortcuts): not probed');
    return { run: true, reason: null, how: 'forced' };
  }
  if (mode === 'off') {
    logger.info('[shortcuts] feature forced off (SHORTCUTS_FEATURE / config.shortcuts): not probed');
    return { run: false, reason: 'Keyboard shortcuts forced off (SHORTCUTS_FEATURE=off or config.shortcuts)', how: 'forced' };
  }
  const present = await probe();
  logger.info(`[shortcuts] feature detected: ${present ? 'yes' : 'no'}`);
  return present ? { run: true, reason: null, how: 'detected' } : { run: false, reason: SHORTCUTS_NOT_DEPLOYED_REASON, how: 'detected' };
}
