import * as fs from 'fs';
import * as path from 'path';
import { Browser, BrowserContext } from '@playwright/test';
import { config } from '../../../config/config';

// WHY (2026-12-01, piece 4): the settings tests change the shortcut preferences (palette key, single-key, enable) in the TEST's
// browser context. Those preferences must never reach the saved state file (src/auth/storageStates/<env>/<role>.json), or every
// later test would start with, say, Ctrl+Space as its palette key. No fixture teardown writes that file; the only writer from a
// test's context is stateGuard.saveGuardedStorageState() through AuthManager.reauthenticatePage() / reauthenticatePageViaUI()
// (a session re-auth in the middle of a test saves the test page's whole context). This reads the key from the saved file so the
// settings tests can prove it was not written (the value before the tests equals the value after). Read only.

const SHORTCUTS_KEY = 'kylas.keyboardShortcuts';

/** The raw value of `kylas.keyboardShortcuts` in the saved state of `role` on this environment, or null when the key or the file is missing. */
export function readSavedShortcutsValue(role: 'admin' | 'restricted'): string | null {
  const file = path.join(__dirname, '../../auth/storageStates', config.env, `${role}.json`);
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { origins?: Array<{ localStorage?: Array<{ name: string; value: string }> }> };
    for (const origin of state.origins ?? []) {
      const item = (origin.localStorage ?? []).find((entry) => entry.name === SHORTCUTS_KEY);
      if (item) return item.value;
    }
  } catch {
    /* missing or unreadable file: treated as holding nothing */
  }
  return null;
}

type StorageStateObject = Exclude<NonNullable<NonNullable<Parameters<Browser['newContext']>[0]>['storageState']>, string>;
type SavedState = {
  cookies?: unknown[];
  origins?: Array<{ origin?: string; localStorage?: Array<{ name: string; value: string }> }>;
};

/**
 * WHY (2026-12-02, piece 5): the tests of the Ctrl K intro (KS11, KSR3) need a context that has NOT seen the intro, and the saved
 * state files carry the user in `seen` (ADR 0020). This builds a context IN MEMORY from the saved state of `role` with the
 * `kylas.keyboardShortcuts` entry removed (session and cookies kept). The state file is only read, never written; no safety net
 * is installed, so the intro stays open until the test dismisses it. The caller closes the context.
 */
export async function newContextWithoutShortcutsEntry(browser: Browser, role: 'admin' | 'restricted'): Promise<BrowserContext> {
  const file = path.join(__dirname, '../../auth/storageStates', config.env, `${role}.json`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as SavedState;
  for (const origin of state.origins ?? []) {
    origin.localStorage = (origin.localStorage ?? []).filter((entry) => entry.name !== SHORTCUTS_KEY);
  }
  return browser.newContext({ storageState: state as StorageStateObject, viewport: { width: 1920, height: 1080 } });
}
