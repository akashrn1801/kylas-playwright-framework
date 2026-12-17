import * as dotenv from 'dotenv';
dotenv.config();

type Environment = 'qa' | 'staging' | 'prod';
export type ShortcutsMode = 'auto' | 'on' | 'off';
const ENV = (process.env.ENV || 'qa') as Environment;

function requireEnv(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required environment variable: ${key}`);
  return val;
}

const ENV_PREFIX = ENV.toUpperCase();

const urls: Record<Environment, { appUrl: string; apiBaseUrl: string }> = {
  qa: { appUrl: process.env.QA_APP_URL || '', apiBaseUrl: process.env.QA_API_BASE_URL || '' },
  staging: {
    appUrl: process.env.STAGING_APP_URL || '',
    apiBaseUrl: process.env.STAGING_API_BASE_URL || '',
  },
  prod: { appUrl: process.env.PROD_APP_URL || '', apiBaseUrl: process.env.PROD_API_BASE_URL || '' },
};

// WHY: only validate the active environment — other envs may not have
// secrets configured in CI and should not cause startup failures
if (!urls[ENV].appUrl) {
  throw new Error(`Missing required environment variable: ${ENV_PREFIX}_APP_URL`);
}

export const config = {
  env: ENV,
  appUrl: urls[ENV].appUrl,
  apiBaseUrl: urls[ENV].apiBaseUrl,
  users: {
    admin: {
      email: requireEnv(`${ENV_PREFIX}_ADMIN_EMAIL`),
      password: requireEnv(`${ENV_PREFIX}_ADMIN_PASSWORD`),
      role: 'admin',
    },
    restricted: {
      email: requireEnv(`${ENV_PREFIX}_RESTRICTED_EMAIL`),
      password: requireEnv(`${ENV_PREFIX}_RESTRICTED_PASSWORD`),
      role: 'restricted',
    },
  },
  // WHY off by default: tests keep what they create and QA is cleaned in one go later. CLEANUP_TEST_DATA=1
  // makes the opt-in cleanup fixtures (leadCleanup, shareRuleCleanup) delete the records they were given.
  cleanupTestData: process.env.CLEANUP_TEST_DATA === '1',
  timeouts: {
    default: Number(process.env.DEFAULT_TIMEOUT) || 30000,
    navigation: Number(process.env.NAVIGATION_TIMEOUT) || 60000,
    expect: Number(process.env.EXPECT_TIMEOUT) || 10000,
  },
  // ADR 0017: a login inside a live session returns the SAME token and expiry, so a session with less than
  // `minRemainingForRunMs` left cannot be extended by logging in again. globalSetup then fails by name (local),
  // or only warns (CI). `renewSession` (SESSION_RENEW=1, local only, never CI) does DELETE /v1/tokens/logout and a
  // fresh login instead; that revokes the token for EVERY holder of the account (CI, other laptops).
  auth: {
    minRemainingForRunMs: Number(process.env.SESSION_MIN_REMAINING_FOR_RUN_MS) || 4 * 60 * 60 * 1000,
    renewSession: process.env.SESSION_RENEW === '1',
  },
  // Billing (Account capacity): per-environment thresholds and the plan each environment is expected to be on.
  // WHY the thresholds are per environment: QA and staging run on a shared, uncleaned data set, so "records left" is the
  // early warning; prod gets its own knob (BILLING_RECORDS_WARN_BELOW) once its real headroom is known. Custom Fields
  // warn under 10 left and never stop a run. `expectedPlan` is the plan NAME as /v1/tenants/usage reports it: Elevate on
  // every environment (prod's was confirmed by the team, 2026-11-26); PROD_EXPECTED_PLAN overrides it if prod moves plan.
  billing: {
    recordsWarnBelow: {
      qa: 10000,
      staging: 10000,
      prod: Number(process.env.BILLING_RECORDS_WARN_BELOW) || 10000,
    },
    customFieldsWarnBelow: 10,
    expectedPlan: {
      qa: 'Elevate',
      staging: 'Elevate',
      prod: process.env.PROD_EXPECTED_PLAN || 'Elevate',
    },
  },
  // Keyboard shortcuts (the Ctrl K command palette, the "?" sheet, g/c chords). 'auto' on every environment: the tests probe the
  // app once per worker (src/modules/shortcuts/shortcutsFeature.ts) and skip with a reason where the feature is not deployed.
  // 'on' / 'off' would pin an environment; the normal way to force is SHORTCUTS_FEATURE=on|off (shortcutsOverride below).
  shortcuts: {
    mode: {
      qa: 'auto',
      staging: 'auto',
      prod: 'auto',
    } as Record<Environment, ShortcutsMode>,
  },
  browser: {
    name: process.env.BROWSER || 'chromium',
    headless: process.env.HEADLESS === 'true',
  },
  // WHY: Centralised retry config — all page objects use this instead of
  // duplicating the same per-env values. Single place to tune retry behaviour.
  searchRetry: {
    qa: { retries: 5, wait: 3000 },
    staging: { retries: 3, wait: 5000 },
    // WHY: Prod indexing lag is higher — 5 retries x 5s = 25s max wait
    prod: { retries: 5, wait: 5000 },
  },
  // WHY: Meetings module needs more retries and longer wait — meeting list
  // loads slower due to calendar data aggregation on QA/Staging environments
  meetingRetry: {
    // WHY: Soft wait — waitFor polls until found or timeout, not a hard sleep
    qa: { retries: 8, wait: 10000 },
    staging: { retries: 5, wait: 8000 },
    // WHY: Prod is slower — increase wait to 8s to handle calendar aggregation lag
    prod: { retries: 5, wait: 8000 },
  },
  // WHY (2026-09-07, PROD Build #4) — a hardcoded `timeout: 5000` on the
  // ellipsis-dropdown "wait for menu item visible" step (identical literal
  // duplicated across DealsPage/LeadsPage/ContactsPage/CompaniesPage) timed
  // out twice on PROD (Deals + Leads "Delete") with zero occurrences on
  // QA/staging. No trace/timing data was reachable to measure the real PROD
  // latency directly (trace.zip only exists on the Jenkins host) — these
  // values are a reasoned default consistent with this file's other per-env
  // ratios (searchRetry/meetingRetry), not a measured number. Revisit with
  // real PROD timing data if it becomes available.
  dropdownMenuItem: {
    qa: { timeout: 5000, attempts: 2 },
    staging: { timeout: 8000, attempts: 2 },
    prod: { timeout: 10000, attempts: 2 },
  },
  execution: {
    workers: Number(process.env.WORKERS) || 2,
    // RETRY_COUNT=0 is honoured (measurement runs: every failure is a first-attempt failure);
    // unset or non-numeric keeps the default of 1. CI never sets it to 0.
    retryCount: process.env.RETRY_COUNT !== undefined && process.env.RETRY_COUNT !== '' && Number.isInteger(Number(process.env.RETRY_COUNT)) && Number(process.env.RETRY_COUNT) >= 0 ? Number(process.env.RETRY_COUNT) : 1,
  },
};

export type UserRole = keyof typeof config.users;
export type Config = typeof config;

// WHY this exists (2026-07-28) — confirmed live TWICE independently, in two
// separate hand-rolled implementations, that config.apiBaseUrl's shape
// (whether it already ends in /v1) differs between local .env (has it) and
// the GitHub Actions CI secrets backing the same variable names (confirmed
// missing it): AuthManager.loginHeadless() 404'd on every headless login in
// CI until fixed with its own inline normalization (getLoginUrl()), and
// DealsPage.ts's fetchCurrentDealApiData() had the identical bug, missed
// during that first fix's own ripple-check because the line was
// pattern-matched but never actually opened and read. Rather than let a
// third hand-rolled copy exist (or leave the first two independently
// drifting), every call site that builds a live API request URL from
// config.apiBaseUrl must route through this ONE function — mirrors this
// codebase's own precedent for exactly this problem shape (see
// src/utils/navigation.ts's safeWaitForURL() consolidation history).
// WHY rewritten 2026-07-30 (a real CI run, 2026-07-29T11:45:35Z "CI — qa
// (regression)", hit `<QA_API_BASE_URL>/v/v1/users/login` — a
// malformed, doubled path): the previous version only checked for the exact
// suffix `/v1` via `endsWith('/v1')`. A configured `apiBaseUrl` ending in the
// PARTIAL segment `/v` (not the full `/v1`) fails that check — `/v` !==
// `/v1` — so the old code appended `/v1` anyway, producing `.../v` + `/v1`
// = `.../v/v1`, exactly the malformed URL seen in CI. Confirmed via direct
// reproduction (not just theory): `buildApiUrl` with a base ending in `/v`
// reliably produced this doubled path before this fix.
// GitHub Actions masks the actual secret value in logs, so the EXACT
// current shape of the CI secret couldn't be directly confirmed — this fix
// is deliberately robust to any of the shapes that could produce this
// symptom, not just the one specific case that could be reproduced locally:
// a base ending in `/v1` (correct), `/v1/` (trailing slash), `/v` (partial/
// truncated), or even an already-doubled `/v/v1` (in case the corruption is
// baked into the stored value itself) — strips trailing `/v1` or `/v`
// segments REPEATEDLY until none remain, then appends exactly one canonical
// `/v1`. This guarantees a single, correct `/v1` regardless of how malformed
// the input already is, rather than only handling the one shape a given
// investigation happened to reproduce.
export function buildApiUrl(path: string): string {
  let base = config.apiBaseUrl.replace(/\/+$/, '');
  while (/\/v1?$/.test(base)) {
    base = base.replace(/\/v1?$/, '');
  }
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}/v1${suffix}`;
}

/**
 * SHORTCUTS_FEATURE=on|off: forces the Keyboard shortcuts tests on (no probe) or off (skipped), for forcing only. Unset or empty:
 * null, the mode in config.shortcuts decides. Any other value throws: a misspelt override must not silently mean "auto".
 */
export function shortcutsOverride(): 'on' | 'off' | null {
  const raw = (process.env.SHORTCUTS_FEATURE ?? '').trim().toLowerCase();
  if (raw === '') return null;
  if (raw === 'on' || raw === 'off') return raw;
  throw new Error(`SHORTCUTS_FEATURE must be "on" or "off" (or unset), got "${process.env.SHORTCUTS_FEATURE}"`);
}

/** The mode the Keyboard shortcuts tests run under: the override when set, else the environment's mode ('auto' everywhere). */
export function shortcutsMode(): ShortcutsMode {
  return shortcutsOverride() ?? config.shortcuts.mode[config.env];
}
