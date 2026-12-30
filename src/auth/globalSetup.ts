import {
  chromium,
  expect,
  FullConfig,
  request as apiRequest,
  APIRequestContext,
} from '@playwright/test';
import { ErrorCollector } from '../error-collector/ErrorCollector';
import { config, buildApiUrl } from '../../config/config';
import * as fs from 'fs';
import * as path from 'path';
import { selectionNeedsProductFixtures } from './productFixtureNeed';
import { ciShortSessionVerdict, effectiveRunWindow } from './runWindow';
import { acquireLoginSlot, clearLoginSlots } from './loginGate';
import { isLoginDatabaseError, isRetryableHttpStatus } from '../utils/retryableStatus';
import { observePressure, retryTransient } from '../utils/pressure';
import { backoffMs, CallKind, parseRetryAfterMs } from '../utils/transientPolicy';
import {
  describeSessionEnd,
  readStoredTokenFromStateFile,
  storedSessionNeedsRefresh,
} from './sessionLifetime';
import { recordSessionInfo } from './sessionInfo';
import { BillingApi } from '../modules/setup/billing/BillingApi';
import { capacityDir, runCapacityGate, selectionIsReadOnly } from '../modules/setup/billing/capacity';
import { readLiveCounts } from '../modules/setup/billing/liveCounts';
import { redactTokens } from '../utils/apiClient';
import { missingKeysInStateFile, saveGuardedStorageStateOrThrow } from './stateGuard';
import { ensureIntroSeen } from '../utils/announcementPopup';
import { readAccessTokenFromStateFile, tokenAcceptedByApi } from './sessionCheck';
import { displayNameFromMe, resolveUserDisplayName } from './userDisplayName';
import {
  generateProductFixtureDefinitions,
  ProductFixtureKey,
  ProductFixtureRecord,
} from '../data/factories/productsAndServicesFactory';

const STORAGE_STATE_DIR = path.join(__dirname, 'storageStates', config.env);

// WHY: added 2026-07-19 — playwright.config.ts's `trace: 'retain-on-failure'`
// only applies to the standard per-test fixture lifecycle. globalSetup runs
// its own browser/context/page entirely outside that mechanism, so a
// globalSetup hang (like the Staging waitUntil:'load' hang this was added
// alongside) produced zero trace/HAR artifact — nothing to inspect after the
// fact. Mirrors the same outputDir convention playwright.config.ts already
// uses (CI vs local split) so these land in a predictable, already-gitignored
// location, not a new one-off path.
const GLOBAL_SETUP_TRACE_DIR = path.join(
  process.env.CI ? 'test-results' : `test-results/${config.env}`,
  'global-setup-traces'
);

// Pre-run capacity snapshot (src/modules/setup/billing/capacity.ts): same output-dir convention as the traces above, so the
// email step finds it next to the run's other artifacts.
const CAPACITY_DIR = capacityDir(config.env);

// ADR 0017: session life a run needs. config.auth.minRemainingForRunMs (4 h) is the full window; a local run of a
// selection of tests is scaled to that selection (src/auth/runWindow.ts). Set once per run in globalSetup().
let runWindowMs = config.auth.minRemainingForRunMs;

async function globalSetup(_playwrightConfig: FullConfig): Promise<void> {
  const runWindow = effectiveRunWindow({
    cliArgs: process.argv.slice(2),
    workers: _playwrightConfig.workers,
    fullWindowMs: config.auth.minRemainingForRunMs,
    explicit: Boolean(process.env.SESSION_MIN_REMAINING_FOR_RUN_MS),
    isCI: Boolean(process.env.CI),
  });
  runWindowMs = runWindow.windowMs;
  console.log(`[globalSetup] Session run window ${Math.round(runWindowMs / 60000)} min: ${runWindow.reason}`);
  ErrorCollector.attachNodeListeners();
  ErrorCollector.resetMainProcessRecoveryEvents();
  fs.mkdirSync(STORAGE_STATE_DIR, { recursive: true });
  fs.mkdirSync(GLOBAL_SETUP_TRACE_DIR, { recursive: true });

  // WHY: Remove any stale advisory-lock directories left behind by a crashed
  // previous run — otherwise AuthManager.withFileLock() would make every
  // worker wait the full 30s timeout before proceeding with login.
  for (const role of ['admin', 'restricted'] as const) {
    const lockPath = path.join(STORAGE_STATE_DIR, `${role}.lock`);
    try {
      fs.rmdirSync(lockPath);
    } catch {
      /* not present */
    }
  }

  clearLoginSlots(STORAGE_STATE_DIR);

  // WHY: --no-sandbox is required inside Docker/Jenkins containers
  // Without it Chromium cannot create a sandbox process and times out
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  try {
    await setupRole('admin', browser);
    await setupRole('restricted', browser);
    // WHY before the product fixtures: they create records, and a run on a full account must stop before it creates anything.
    await runCapacityGateStep();
    // WHY here, not inside setupRole() or a separate script: both roles are
    // now guaranteed authenticated (their storageState files exist and are
    // fresh — see getAccessTokenForRole() below, which reads them directly),
    // and `browser` is still open — though this function doesn't actually
    // need a browser at all, only a standalone API request context.
    // WHY conditional (2026-10-06): see productFixtureNeed.ts — only invocations
    // that may run a Products & Services spec need the fixtures. Every
    // ambiguous case resolves to "create", so a wrong skip is not reachable
    // by an unrecognised command line; and if one ever were, the accessor
    // (getProductFixture) throws a "no fixture file / fixture not found"
    // error rather than returning data.
    const need = selectionNeedsProductFixtures(
      process.argv.slice(2),
      _playwrightConfig.projects.map((project) => project.testDir)
    );
    if (need.needed) {
      console.log(`[globalSetup] Product fixtures: creating — ${need.reason}`);
      await ensureProductFixtures(browser);
    } else {
      console.log(`[globalSetup] Product fixtures: SKIPPED — ${need.reason}`);
      // WHY remove any stale file: a fixture file left by an EARLIER run on a
      // developer machine would otherwise be read by getProductFixture() as
      // if it were fresh. Deleting it turns a wrongly-skipped P&S test into a
      // loud "no fixture file found" error instead of silently stale data.
      try {
        fs.rmSync(PRODUCT_FIXTURES_FILE, { force: true });
      } catch {
        /* nothing to remove */
      }
    }
  } finally {
    await browser.close();
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Capacity gate (2026-11-26)
// ──────────────────────────────────────────────────────────────────────────
// WHY (see src/modules/setup/billing/capacity.ts): at its record limit Kylas answers every create with the "Upgrade your plan"
// modal, which once made 57 tests fail far from the cause. ONE read-only GET /v1/tenants/usage as admin, before any test:
// 0 records left stops the run, under the threshold or an unexpected plan only warns, and a snapshot is saved for the
// email's "added by this run". WHY a failing call stops the run too (no "continue and hope"): without the reading the
// run cannot know whether it is about to hit the limit. 429/5xx are retried first (withTransientRetry); a real 4xx is not.
async function runCapacityGateStep(): Promise<void> {
  const api = await BillingApi.forToken(await getAccessTokenForRole('admin'));
  try {
    await runCapacityGate({
      // redactTokens: a transport error from the request layer can carry the Authorization header (rule 22)
      fetchUsage: () =>
        withTransientRetry('capacity gate: GET /v1/tenants/usage', () => api.getUsage()).catch((error) => {
          throw new Error(redactTokens(String(error)));
        }),
      env: config.env,
      thresholds: {
        recordsWarnBelow: config.billing.recordsWarnBelow[config.env],
        customFieldsWarnBelow: config.billing.customFieldsWarnBelow,
        expectedPlan: config.billing.expectedPlan[config.env],
      },
      dir: CAPACITY_DIR,
      now: new Date(),
      // what the run starts from, per entity (creates show only here: billing counts them at the nightly refresh)
      fetchLive: () => readLiveCounts(api, new Date()),
      // billing period and currency for the email's plan header (the price is not in the API and the gate opens no browser)
      fetchBilling: async () => {
        const details = await withTransientRetry('capacity gate: GET /v1/tenants/subscription-details', () => api.getSubscriptionDetails());
        return { period: details.period ?? null, currency: details.currency ?? null };
      },
      // a run that only reads cannot hit the limit: warn instead of stopping (decided from the command line)
      readOnlyRun: selectionIsReadOnly(process.argv.slice(2)),
      log: (line) => console.log(line),
      warn: (line) => console.warn(line),
    });
  } finally {
    await api.dispose();
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Products & Services — fresh-per-run fixture creation
// ──────────────────────────────────────────────────────────────────────────
// WHY this is unconditional creation, not get-or-create (redesigned
// 2026-08-11, reversing the original "3 permanent fixtures, created once,
// reused forever" model): confirmed and approved design change — every
// distinct test run now creates its OWN fresh set of 3 products (realistic
// name + run-unique suffix + a "[QA-Auto]" tag, see
// generateProductFixtureDefinitions() in productsAndServicesFactory.ts),
// used by every test WITHIN that run. Products are never deleted, so this
// means real, permanent accumulation in the shared Products & Services
// picker over time — a deliberate, accepted tradeoff, not a defect. The
// old search-first/found-or-create/active-state-drift-check logic existed
// specifically to protect a permanent shared record, which no longer
// applies — removed entirely. No search step remains at all: the create
// response itself returns the new record's id directly, so there's nothing
// left to look up afterward.
//
// WHY a standalone Playwright APIRequestContext (request.newContext()), not a
// browser page: every create here is a pure API call — no DOM interaction
// needed. The access token is read directly out of the storageState JSON
// setupRole() just saved (see getAccessTokenForRole()), mirroring
// authManager.ts's loginHeadless() "page.request + buildApiUrl()" shape,
// without the overhead of a real browser page.
const PRODUCT_FIXTURES_DIR = path.join(__dirname, '..', 'data', 'productFixtures');
const PRODUCT_FIXTURES_FILE = path.join(PRODUCT_FIXTURES_DIR, `${config.env}.json`);

// Shape of one entry in the Products layout's per-field `pickLists` array —
// confirmed live (2026-08-10) via GET /v1/products/layout?view=create.
interface ProductPickListOption {
  id: number;
  name: string;
  displayName: string;
  disabled: boolean;
}

interface ProductLayoutField {
  name: string;
  pickLists: ProductPickListOption[] | null;
}

interface ProductLayoutResponse {
  sections: Array<{ fields: ProductLayoutField[] }>;
}

interface CurrencyOption {
  id: number;
  name: string; // e.g. "INR"
  displayName: string;
}

// WHY this exists at all — the real, confirmed CREATE request body requires
// numeric ids for countryOfOrigin/category/units (each `{id, name, ...}` or,
// for units, an array of them) and price.currencyId, NOT plain display
// strings. These ids are per-environment reference data (confirmed live:
// qa's "Products" category id is 469184, "India" is 175, "Pieces (p)" is
// 469198, "INR" currency is 431) — hardcoding any of them would silently
// break on staging/prod, where the same reference rows almost certainly have
// different auto-increment ids. Resolving every id LIVE, by exact
// `displayName` match, from GET /v1/products/layout?view=create (country/
// category/units) and GET /v1/currencies (currency) is the only way to
// create a fixture correctly on every environment without guessing —
// mirrors this codebase's own standing rule (CLAUDE.md rule 4: read live
// options, never hardcode) applied to a create-payload id instead of a UI
// click.
interface ProductReferenceData {
  categoryIdByName: Map<string, number>;
  countryIdByName: Map<string, number>;
  unitsIdByName: Map<string, number>;
  currencyIdByName: Map<string, number>;
}

async function loadProductReferenceData(
  apiContext: APIRequestContext,
  adminToken: string
): Promise<ProductReferenceData> {
  const authHeaders = { Authorization: `Bearer ${adminToken}`, Accept: 'application/json' };

  const layoutResponse = await apiContext.get(buildApiUrl('/products/layout?view=create'), {
    headers: authHeaders,
  });
  if (!layoutResponse.ok()) {
    throw new Error(
      `[globalSetup] Could not load product reference data — GET /products/layout?view=create ` +
        `returned HTTP ${layoutResponse.status()}`
    );
  }
  const layout = (await layoutResponse.json()) as ProductLayoutResponse;
  const fields = layout.sections.flatMap((s) => s.fields);
  const byName = (fieldName: string): Map<string, number> => {
    const field = fields.find((f) => f.name === fieldName);
    const map = new Map<string, number>();
    for (const option of field?.pickLists ?? []) {
      map.set(option.displayName, option.id);
    }
    return map;
  };

  const currencyResponse = await apiContext.get(buildApiUrl('/currencies'), {
    headers: authHeaders,
  });
  if (!currencyResponse.ok()) {
    throw new Error(
      `[globalSetup] Could not load currency reference data — GET /currencies returned ` +
        `HTTP ${currencyResponse.status()}`
    );
  }
  const currencies = (await currencyResponse.json()) as CurrencyOption[];
  const currencyIdByName = new Map(currencies.map((c) => [c.name, c.id]));

  return {
    categoryIdByName: byName('category'),
    countryIdByName: byName('countryOfOrigin'),
    unitsIdByName: byName('units'),
    currencyIdByName,
  };
}

function resolveRefId(map: Map<string, number>, name: string, fieldLabel: string): number {
  const id = map.get(name);
  if (id === undefined) {
    throw new Error(
      `[globalSetup] Fixture creation failed: "${name}" is not a valid live option for ${fieldLabel} ` +
        `on ENV=${config.env}. Valid options: ${Array.from(map.keys()).join(', ')}`
    );
  }
  return id;
}

// WHY manual JWT decode, not a library: mirrors authManager.ts's own
// documented mechanism exactly — the real accessToken lives inside the JWT's
// own payload (`payload.data.accessToken`), not the raw token string itself.
// Confirmed live via the identical decode during this module's own
// investigation (see docs/known-issues/products-and-services.md).
async function getAccessTokenForRole(role: 'admin' | 'restricted'): Promise<string> {
  const stateFile = path.join(STORAGE_STATE_DIR, `${role}.json`);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
    origins?: Array<{ localStorage?: Array<{ name: string; value: string }> }>;
  };
  for (const origin of state.origins ?? []) {
    const tokenEntry = origin.localStorage?.find((item) => item.name === 'token');
    if (tokenEntry) {
      const payloadJson = Buffer.from(tokenEntry.value.split('.')[1], 'base64').toString('utf8');
      const payload = JSON.parse(payloadJson) as { data?: { accessToken?: string } };
      if (payload?.data?.accessToken) {
        return payload.data.accessToken;
      }
    }
  }
  throw new Error(
    `[globalSetup] Could not extract an access token from the saved storage state for role: ${role}`
  );
}

// WHY this retry helper exists, and why it mirrors setupRole()'s own
// 3-attempt/backoff shape rather than inventing a new one (2026-09-29, real
// sandbox run 36537195806): confirmed via direct evidence that
// loadProductReferenceData()/createOneProductFixture() — together, 5
// unprotected HTTP calls per job (2 GETs + 3 product-create POSTs), with
// ZERO retry anywhere — are exposed to real, transient HTTP 429s under this
// feature's own increased CI concurrency. The formFields CI carve-out (see
// docs/known-issues/rate-limits-and-error-pages.md) raised sandbox's peak
// concurrent globalSetup invocations from 8 to 10 (6 dedicated formFields
// shards + 4 rest-of-suite shards, all starting within the same ~30s
// window). Direct evidence this is real, not coincidental: the prior 8-job
// run shows ZERO occurrences of a 429 on this exact call anywhere in its
// log; the first 10-job run had exactly ONE — on the *last*-starting job of
// the ten, landing in what was most plausibly an already-saturated
// rate-limit window from the other 9's near-simultaneous calls (9/10
// succeeded outright). This is a genuinely transient, load-dependent
// condition — not a hard "10 concurrent always fails" ceiling — so a bounded
// retry is the proportionate fix, not reducing job parallelism (which would
// roughly double this track's wall-clock time to buy protection against a
// failure mode a retry already fully absorbs).
//
// WHY retry only 429/5xx, never a real 4xx (400/404/422/etc.): those
// indicate something is actually wrong (bad request shape, missing
// reference data, real validation failure) — blindly retrying one would
// only delay a real failure by up to ~15s while producing 3x the noise, per
// this exact codebase's own established distinction elsewhere (e.g.
// createCompany/createLead/createContact's transient-vs-real-400
// classification in docs/known-issues/rbac-and-test-isolation.md's "RBAC test-isolation and app-bug
// investigations" entry).
// ADR 0030: this helper now runs on the shared policy (transientPolicy.ts): backoff with jitter, budgets, counted as layer "setup"
// (the old fixed 5 s / 10 s waits are gone). The HTTP status is read from the error text (callers throw "HTTP <status>"). A
// product-fixture POST passes `kind: 'create'` and a `notWritten` check (ADR 0017): it is repeated on 429, and on a 5xx or a reset only
// when the lookup by the fixture's unique name shows nothing was written (before, a 5xx create was repeated with no check).
async function withTransientRetry<T>(
  description: string,
  fn: () => Promise<T>,
  options: { kind?: CallKind; notWritten?: () => Promise<boolean | null> } = {}
): Promise<T> {
  type Attempt = { ok: true; value: T } | { ok: false; error: unknown };
  const result = await retryTransient<Attempt>(
    'setup',
    description,
    options.kind ?? 'read',
    async () => {
      try {
        return { value: { ok: true, value: await fn() }, outcome: { status: 200 } };
      } catch (error) {
        const match = /\bHTTP (\d{3})\b/.exec(error instanceof Error ? error.message : String(error));
        // status 0 = "not an HTTP answer we know": definitive, never repeated (only a parsed 429/5xx is transient)
        const status = match ? Number(match[1]) : 0;
        return { value: { ok: false, error }, outcome: { status } };
      }
    },
    { notWritten: options.notWritten }
  );
  if (!result.value.ok) throw result.value.error;
  return result.value.value;
}

// KI-92 (sandbox run 48043499497, shard 4; hardened, root cause not confirmed): the fixture POST answered
// `400 {"code":"001002","message":"Uhoh! We are not able to recognize you..."}` once, while the same admin token was accepted
// 0.3 s before (capacity gate, reference-data reads) and 0.3 s after (teardown); no other shard logged a 001002. The refusal
// happens at authentication, before the create, so one repeat is allowed, but only after a CHECK (ADR 0017): the fixture's
// unique name must not exist yet, and the owner's token is tested (rejected = fresh login, accepted = a 1 s pause).
// Two attempts in all; a second 001002, an unprovable "not written", or any other answer fails by name at once.
const FIXTURE_TOKEN_REFUSAL_PATTERN = /could not be created: HTTP 400 — .*"code"\s*:\s*"001002"/s;

export function isFixtureTokenRefusal(error: unknown): boolean {
  return FIXTURE_TOKEN_REFUSAL_PATTERN.test(error instanceof Error ? error.message : String(error));
}

export interface FixtureRecoveryDeps {
  /** One POST attempt (the 429/5xx retry of withTransientRetry lives inside it). */
  create: () => Promise<ProductFixtureRecord>;
  /** Whether a product with the fixture's unique name exists now; null = the lookup could not be made. */
  nameExists: () => Promise<boolean | null>;
  tokenAccepted: () => Promise<boolean>;
  relogin: () => Promise<void>;
  pause: (ms: number) => Promise<void>;
  onRecovery: (detail: string) => void;
}

export async function createFixtureRecovering(key: ProductFixtureKey, deps: FixtureRecoveryDeps): Promise<ProductFixtureRecord> {
  try {
    return await deps.create();
  } catch (first) {
    if (!isFixtureTokenRefusal(first)) throw first;
    const firstMessage = first instanceof Error ? first.message : String(first);
    const exists = await deps.nameExists().catch(() => null);
    if (exists !== false) {
      throw new Error(
        `[globalSetup] Fixture "${key}": the create answered 001002 and it cannot be shown that nothing was written ` +
          `(lookup by name: ${exists === true ? 'the product exists' : 'unavailable'}) — not repeating it. First answer: ${firstMessage}`
      );
    }
    let accepted: boolean;
    try {
      accepted = await deps.tokenAccepted();
    } catch (checkError) {
      throw new Error(`[globalSetup] Fixture "${key}": the create answered 001002 and the token check failed (${String(checkError)}) — not repeating it. First answer: ${firstMessage}`);
    }
    deps.onRecovery(
      `fixture ${key}: create answered 001002, nothing written; token ${accepted ? 'still accepted, pausing 1 s' : 'rejected, logging in again'} — attempt 1/2`
    );
    if (accepted) await deps.pause(1000);
    else await deps.relogin();
    try {
      return await deps.create();
    } catch (second) {
      throw new Error(`${second instanceof Error ? second.message : String(second)} (attempt 2/2, after one recovery from 001002; first answer: ${firstMessage})`);
    }
  }
}

// Read-only: GET /v1/products/lookup?q=name:<name> (the lookup the app's own product fields use, network-captured 2026-08-10;
// see BasePage.selectLookupOptionByName's comment). The index and the lookup may miss an inactive or just-written product, so a
// "no" is best effort. null = no usable answer.
async function productNameExists(apiContext: APIRequestContext, token: string, name: string): Promise<boolean | null> {
  const response = await apiContext.get(buildApiUrl(`/products/lookup?q=${encodeURIComponent(`name:${name}`)}`), {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!response.ok()) return null;
  const body = (await response.json().catch(() => null)) as unknown;
  const rows = Array.isArray(body) ? body : (body as { content?: unknown } | null)?.content;
  if (!Array.isArray(rows)) return null;
  return rows.some((row) => (row as { name?: unknown } | null)?.name === name);
}

// WHY failure here is the SAME severity as a login failure (hard stop, not a
// caught-and-continue): per the design doc's guardrail #4 — a silently
// missing/wrong fixture would otherwise surface many specs later as a
// confusing "product not found" error with no obvious connection to its real
// cause.
async function ensureProductFixtures(browser: PwBrowser): Promise<void> {
  fs.mkdirSync(PRODUCT_FIXTURES_DIR, { recursive: true });

  const adminToken = await getAccessTokenForRole('admin');
  const apiContext = await apiRequest.newContext();
  try {
    const referenceData = await withTransientRetry('loadProductReferenceData', () =>
      loadProductReferenceData(apiContext, adminToken)
    );
    const records: Partial<Record<ProductFixtureKey, ProductFixtureRecord>> = {};
    // WHY generated exactly once per run, here: this is the ONE call site —
    // globalSetup runs in its own process, separate from every test worker,
    // so calling this again from a worker process would produce DIFFERENT
    // random values. Every other reader must go through the persisted JSON
    // file (getProductFixture()), never call the generator directly.
    const fixtureDefinitions = generateProductFixtureDefinitions();

    for (const fixture of fixtureDefinitions) {
      console.log(
        `[globalSetup] Creating fresh product fixture: ${fixture.key} ("${fixture.data.name}")`
      );
      // The token is read per attempt: a recovery from 001002 may have replaced the saved state (KI-92).
      records[fixture.key] = await createFixtureRecovering(fixture.key, {
        create: () =>
          withTransientRetry(
            `createOneProductFixture(${fixture.key})`,
            async () => createOneProductFixture(apiContext, await getAccessTokenForRole('admin'), fixture, referenceData),
            {
              kind: 'create',
              notWritten: async () => {
                const exists = await productNameExists(apiContext, await getAccessTokenForRole(fixture.owner), fixture.data.name);
                return exists === null ? null : !exists;
              },
            }
          ),
        nameExists: async () => productNameExists(apiContext, await getAccessTokenForRole(fixture.owner), fixture.data.name),
        tokenAccepted: async () => tokenAcceptedByApi(fixture.owner, await getAccessTokenForRole(fixture.owner)),
        relogin: () => establishRole(fixture.owner, browser, true),
        pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        onRecovery: (detail) => {
          ErrorCollector.recordRecoveryEvent({ kind: 'globalsetup-transient-retry', outcome: 'retrying', detail });
          console.warn(`[globalSetup] ${detail}`);
        },
      });
    }

    fs.writeFileSync(PRODUCT_FIXTURES_FILE, JSON.stringify(records, null, 2));
    console.log(`[globalSetup] Product fixtures persisted: ${PRODUCT_FIXTURES_FILE}`);
  } finally {
    await apiContext.dispose();
  }
}

async function createOneProductFixture(
  apiContext: APIRequestContext,
  adminToken: string,
  fixture: ReturnType<typeof generateProductFixtureDefinitions>[number],
  referenceData: ProductReferenceData
): Promise<ProductFixtureRecord> {
  // Create it, authenticated as its owning role, so the record's real
  // createdBy/ownership matches `fixture.owner` (confirmed live: Kylas
  // records createdBy from whichever token made the POST — not always
  // admin).
  const ownerToken =
    fixture.owner === 'admin' ? adminToken : await getAccessTokenForRole('restricted');

  // WHY this exact body shape, field by field: network-captured live
  // (2026-08-10) from a real UI Save click — see
  // docs/known-issues/products-and-services.md's investigation notes. Not derived
  // from the response shape (which differs in small ways, e.g. `disabled`
  // appears on countryOfOrigin/category's response objects but was absent
  // from the real request's `units` entries) — this is the literal request
  // body, not a guess.
  const createResponse = await apiContext.post(buildApiUrl('/products'), {
    headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    data: {
      name: fixture.data.name,
      price: {
        currencyId: resolveRefId(referenceData.currencyIdByName, 'INR', 'currency'),
        value: fixture.data.price,
      },
      description: `<div>${fixture.data.description}</div>`,
      hsnSacCode: fixture.data.hsnSacCode,
      countryOfOrigin: {
        id: resolveRefId(
          referenceData.countryIdByName,
          fixture.data.countryOfOrigin,
          'countryOfOrigin'
        ),
        name: fixture.data.countryOfOrigin,
        disabled: false,
      },
      category: {
        id: resolveRefId(referenceData.categoryIdByName, fixture.data.category, 'category'),
        name: fixture.data.category,
        disabled: false,
      },
      units: [
        {
          id: resolveRefId(referenceData.unitsIdByName, fixture.data.units, 'units'),
          name: fixture.data.units,
        },
      ],
      isActive: fixture.data.isActive,
      customFieldValues: {},
    },
  });
  if (!createResponse.ok()) {
    const errorBody = await createResponse.text().catch(() => '');
    throw new Error(
      `[globalSetup] Fixture "${fixture.key}" ("${fixture.data.name}") could not be created: ` +
        `HTTP ${createResponse.status()} — ${errorBody}`
    );
  }
  const createdBody = (await createResponse.json()) as { id: number | string };
  console.log(`[globalSetup] Created product fixture: ${fixture.key} (id: ${createdBody.id})`);
  return {
    key: fixture.key,
    owner: fixture.owner,
    name: fixture.data.name,
    id: String(createdBody.id),
    isActive: fixture.data.isActive,
    price: fixture.data.price,
    description: fixture.data.description,
    hsnSacCode: fixture.data.hsnSacCode,
    countryOfOrigin: fixture.data.countryOfOrigin,
    category: fixture.data.category,
    units: fixture.data.units,
  };
}

// ADR 0016 (S1): the one place a saved session is validated — one authenticated, read-only API
// call per role (what the app itself needs), instead of every worker opening the app in a
// browser. Only a transport error, 429 or 5xx is retried (ADR 0014 §1, bounded, 3 tries);
// 401/403 means the session is not usable; any other 4xx is reported with status and body.
async function sessionAcceptedByApi(role: 'admin' | 'restricted'): Promise<boolean> {
  return tokenAcceptedByApi(role, await getAccessTokenForRole(role));
}

type Role = 'admin' | 'restricted';
type PwBrowser = import('@playwright/test').Browser;

async function setupRole(role: Role, browser: PwBrowser): Promise<void> {
  await establishRole(role, browser, false);
  await enforceSessionLife(role, browser);
}

// ADR 0017: a login inside a live session returns the SAME token and expiry, so logging in again cannot give a
// run more time. Every run reports when each session ends; a session with less than the run window left fails by
// name locally, only warns in CI (CI shards share the account: a logout there would revoke every other job's
// token) unless the job opts in with SESSION_ENFORCE_WINDOW=1 (qa/stage shards, ADR 0022: fails at minute 1), and is
// renewed only on request (SESSION_RENEW=1, local), which logs out and starts a fresh session.
async function enforceSessionLife(role: Role, browser: PwBrowser): Promise<void> {
  const stateFile = path.join(STORAGE_STATE_DIR, `${role}.json`);
  const windowMs = runWindowMs;
  const windowMin = Math.round(windowMs / 60000);
  const read = (): { endIso: string; minutesLeft: number } | null => {
    const raw = readStoredTokenFromStateFile(stateFile);
    return raw ? describeSessionEnd(raw) : null;
  };
  let end = read();
  if (!end) {
    console.warn(`[globalSetup] Session end for ${role} could not be read from the saved state`);
    return;
  }
  const record = (e: { endIso: string; minutesLeft: number }): boolean => {
    const below = e.minutesLeft * 60000 < windowMs;
    recordSessionInfo(config.env, {
      role,
      endIso: e.endIso,
      minutesLeft: e.minutesLeft,
      belowRunWindow: below,
    });
    console.log(
      `[globalSetup] ${role} session ends at ${e.endIso} (${e.minutesLeft} min left; run window ${windowMin} min)`
    );
    return below;
  };
  if (!record(end)) return;

  if (process.env.CI) {
    const verdict = ciShortSessionVerdict({
      role,
      endIso: end.endIso,
      minutesLeft: end.minutesLeft,
      windowMin,
      enforce: process.env.SESSION_ENFORCE_WINDOW === '1',
      runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT) || undefined,
      windowFix: process.env.SESSION_WINDOW_FIX === 'wait' ? 'wait' : 'renew',
    });
    if (verdict.action === 'fail') throw new Error(verdict.message);
    console.warn(verdict.message);
    return;
  }
  if (!config.auth.renewSession) {
    throw new Error(
      `[globalSetup] The ${role} session ends at ${end.endIso} (${end.minutesLeft} min left), less than the ${windowMin} min run window. ` +
        'A login inside a live session returns the same token, so logging in again cannot help. ' +
        `Start the run after ${end.endIso}, or set SESSION_RENEW=1 to log out and start a fresh 12 h session ` +
        `(this revokes the token of EVERY holder of the ${role} account, including CI and other laptops).`
    );
  }
  console.warn(
    `[globalSetup] SESSION_RENEW=1: logging out the ${role} session (DELETE /v1/tokens/logout) and starting a fresh one. ` +
      `RISK: this kills the token for every holder of the ${role} account, including CI and other laptops.`
  );
  await logoutSession(role, stateFile);
  await establishRole(role, browser, true);
  end = read();
  if (!end || record(end)) {
    throw new Error(
      `[globalSetup] The ${role} session still has less than the ${windowMin} min run window after logout and a fresh login` +
        (end ? ` (ends ${end.endIso}, ${end.minutesLeft} min left)` : '') +
        '. Is SESSION_MIN_REMAINING_FOR_RUN_MS longer than a whole session?'
    );
  }
}

// The app's own "Logout": DELETE /v1/tokens/logout with the ACCESS token in the body (live test 2026-11-17: no body
// answers 400 000004; 200 revokes the token for every holder). Never /tokens/force-logout: that logs out ALL users.
async function logoutSession(role: Role, stateFile: string): Promise<void> {
  const accessToken = readAccessTokenFromStateFile(stateFile);
  if (!accessToken)
    throw new Error(
      `[globalSetup] Cannot log out the ${role} session: no access token in ${path.basename(stateFile)}`
    );
  const context = await apiRequest.newContext();
  try {
    const response = await context.delete(buildApiUrl('/tokens/logout'), {
      data: { token: accessToken },
    });
    if (!response.ok()) {
      throw new Error(
        `[globalSetup] Logout of the ${role} session failed: HTTP ${response.status()} ${(await response.text()).slice(0, 200)}`
      );
    }
    console.log(`[globalSetup] ${role} session logged out (HTTP ${response.status()})`);
  } finally {
    await context.dispose();
  }
}

async function establishRole(role: Role, browser: PwBrowser, forceLogin: boolean): Promise<void> {
  const stateFile = path.join(STORAGE_STATE_DIR, `${role}.json`);
  const credentials = config.users[role];

  // WHY: in CI always force fresh login — cached state from previous
  // builds may be expired or from a different environment
  if (fs.existsSync(stateFile) && !process.env.CI && !forceLogin) {
    const age = Date.now() - fs.statSync(stateFile).mtimeMs;
    const missingKeys = missingKeysInStateFile(stateFile);
    if (missingKeys.length > 0) {
      // ADR 0017: a token the API accepts is not enough, the app's own user keys must be there too
      console.log(
        `[globalSetup] Saved state for ${role} lacks the session keys ${missingKeys.join(', ')} — logging in again`
      );
    } else if (age < 1 * 60 * 60 * 1000 && storedSessionNeedsRefresh(stateFile)) {
      console.log(
        `[globalSetup] Saved state for ${role} has too little lifetime left for a test (ADR 0016) — logging in again`
      );
    } else if (age < 1 * 60 * 60 * 1000) {
      const accepted = await sessionAcceptedByApi(role).catch((error) => {
        console.warn(
          `[globalSetup] Session check for ${role} could not be completed: ${String(error)}`
        );
        return false;
      });
      if (accepted) {
        console.log(`[globalSetup] Reusing fresh state for: ${role} (accepted by the API)`);
        return;
      }
      console.log(
        `[globalSetup] Saved state for ${role} was not accepted by the API — logging in again`
      );
    }
  }

  // WHY: A single failed page.goto()/login-click here aborts the ENTIRE suite
  // run with zero retry, unlike authManager.ts's runtime re-login path which
  // already retries navigation 3x. Mirror that same 3-attempt/backoff pattern
  // for this one-time, most-consequential login.
  const maxAttempts = 3;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`[globalSetup] Logging in as: ${role} (attempt ${attempt}/${maxAttempts})`);
    const releaseLoginSlot = await acquireLoginSlot(STORAGE_STATE_DIR, `globalSetup login ${role}`);
    const context = await browser.newContext();
    // ADR 0016 / ADR 0014 §1: the login request's own answer decides whether another attempt is
    // allowed. 429/5xx or no answer: retry as before; the exact login 400 000004 "Database error" is
    // retried too (ADR 0017, login is idempotent); any other 4xx is definitive and fails naming
    // status, code and message.
    let loginRejection: { status: number; body: string; retryAfter?: string } | null = null;
    // WHY: retain-on-failure, same convention as playwright.config.ts's own
    // test-level tracing — start unconditionally (cheap), only save the
    // trace to disk if this attempt actually fails, so a green CI run never
    // accumulates trace zips for a login that worked fine.
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    let capturedUserName = '';
    let succeeded = false;

    page.on('response', async (r) => {
      if (r.request().method() === 'PUT' && /\/users\/login(\?|$)/.test(r.url()) && !r.ok()) {
        loginRejection = {
          status: r.status(),
          body: (await r.text().catch(() => '')).slice(0, 300),
          retryAfter: r.headers()['retry-after'],
        };
      }
    });

    // Intercept /v1/users/me response to capture display name
    page.on('response', async (r) => {
      if (r.url().includes('/v1/users/me') && r.status() === 200) {
        const body = await r.json().catch(() => null);
        const n = displayNameFromMe(body);
        if (n) capturedUserName = n;
      }
    });

    try {
      // WHY: Jenkins server is slower than local — 30s default is not enough
      // for the initial page load on a memory-constrained CI server
      // WHY: "commit" fires on first byte received — more reliable than
      // "domcontentloaded" in headless Docker where JS may hang on load
      await page.goto(config.appUrl, { waitUntil: 'commit', timeout: 60000 });
      await page.locator('#input_email').waitFor({ state: 'visible', timeout: 60000 });
      await page.locator('#input_email').fill(credentials.email);
      await page.locator('#input_password').fill(credentials.password);
      await page.locator('#loginBtn').click();
      // WHY: fixed 2026-07-19 — this bare waitForURL() had no explicit
      // waitUntil, so it defaulted to Playwright's 'load', which waits for
      // EVERY resource on the page (analytics, chat widgets, tracking
      // pixels) to finish, not just the URL changing — the exact same
      // mechanism BasePage.waitForUrl() was already hardened against
      // (2026-07-07, see that method's own comment). Two consecutive
      // stage.yml runs hung the full 120000ms here, 3/3 attempts each run,
      // while a manual Staging login succeeds in ~2s — consistent with a
      // headless/extension-free CI context never firing 'load' for some
      // third-party resource the app waits on. This line pre-dates this
      // fix by ~2 months (introduced 2026-05-22, briefly swapped to
      // 'networkidle' and reverted the same day in early June) and was
      // never brought in line with the domcontentloaded convention
      // established elsewhere. Bringing it in line here, matching the one
      // proven fix already in this codebase rather than guessing a new one.
      await page.waitForURL(/sales\//, {
        timeout: config.timeouts.navigation,
        waitUntil: 'domcontentloaded',
      });

      // WHY: validate we actually landed on the app not redirected back to login
      const currentUrl = page.url();
      if (currentUrl.includes('signIn') || currentUrl.includes('login')) {
        throw new Error(
          `[globalSetup] Login failed for ${role} — redirected to ${currentUrl}. Check credentials for ENV=${config.env}`
        );
      }

      try {
        const dismissBtn = page.locator('#cancel[data-dismiss="modal"]');
        await dismissBtn.waitFor({ state: 'visible', timeout: 5000 });
        await dismissBtn.click();
        await dismissBtn.waitFor({ state: 'hidden', timeout: 5000 });
        console.log(`[globalSetup] Dismissed popup for: ${role}`);
      } catch {
        // No popup — continue
      }

      // KI-78 (qa run 46019807812: this login never dismissed the Ctrl K intro, so every state it saved lacked
      // `kylas.keyboardShortcuts.seen` and 48 of 66 failures were the pop-up covering raw clicks). Dismissed here like
      // AuthManager._doLogin does (up to 8 s, it shows a few seconds after load); when it did not show in time the user is
      // written into `seen` directly, so the saved state always carries it (ADR 0020). Throws only without a userId.
      await ensureIntroSeen(page, `globalSetup ${role}`, 8000);

      // B6 (G6): the 2026-09-28 failure was a saved state whose `token` could not be decoded
      // ("Could not extract an access token ... restricted", 4 s after storageState()). The old answer was a loop that
      // slept 2 s and re-saved up to 3 times. The real condition is "the token in localStorage decodes to a JWT with
      // data.accessToken", so it is awaited in the page BEFORE the state is saved (same decode as
      // getAccessTokenForRole, url-safe base64 included). stateGuard already waits for the keys to exist; this adds
      // that they are usable. Root cause of the 2026-09-28 occurrence is still not confirmed (never reproduced):
      // this is hardening, labelled as such. A token that never decodes throws by name BEFORE the save (the previous
      // state file stays) and the outer login attempt loop retries the whole login.
      try {
        await page.waitForFunction(
          () => {
            try {
              const token = window.localStorage.getItem('token');
              if (!token) return false;
              const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
              return !!JSON.parse(window.atob(payload))?.data?.accessToken;
            } catch {
              return false;
            }
          },
          undefined,
          { timeout: 15000 }
        );
      } catch (error) {
        // Thrown BEFORE the save: an undecodable token must never be written to the state file.
        throw new Error(
          `[globalSetup] The token in localStorage never decoded for ${role}; previous state file kept: ${String(error)}`
        );
      }
      await saveGuardedStorageStateOrThrow(page, stateFile, `globalSetup ${role}`, 15000, { requireIntroSeen: true });
      await getAccessTokenForRole(role);
      if (!(await sessionAcceptedByApi(role))) {
        throw new Error(
          `[globalSetup] The API rejected (401/403) the session just created for ${role}`
        );
      }
      console.log(`[globalSetup] State saved for: ${role}`);

      // Save captured display name to userNames.json
      // B6 (G6): the name comes from the GET /v1/users/me answer the listener above records. Wait for that capture
      // (same 2 s bound the fixed pause had; ends as soon as the name is there). The `userName` localStorage key
      // cannot stand in: it holds the login e-mail, not the display name.
      await expect
        .poll(() => capturedUserName, { timeout: 2000 })
        .not.toBe('')
        .catch(() => undefined);
      if (capturedUserName) {
        const namesFile = path.join(STORAGE_STATE_DIR, 'userNames.json');
        const existing = fs.existsSync(namesFile)
          ? JSON.parse(fs.readFileSync(namesFile, 'utf8'))
          : {};
        existing[role] = capturedUserName.trim();
        fs.writeFileSync(namesFile, JSON.stringify(existing, null, 2));
        console.log(`[globalSetup] Display name saved for ${role}: ${capturedUserName.trim()}`);
      } else {
        // qa run 47276248898 shard 2: the listener caught nothing for restricted. Ask the API with this role's token instead (one call).
        try {
          const name = await resolveUserDisplayName(role, { refresh: true });
          console.log(`[globalSetup] Display name for ${role} read from GET /v1/users/me: ${name}`);
        } catch (error) {
          console.warn(`[globalSetup] Could not capture display name for ${role}: ${String(error)}`);
        }
      }

      succeeded = true;
      return;
    } catch (error) {
      lastError = error;
      console.warn(
        `[globalSetup] Login attempt ${attempt}/${maxAttempts} failed for ${role}: ${String(error)}`
      );
      const rejection = loginRejection as { status: number; body: string; retryAfter?: string } | null;
      const databaseError =
        rejection !== null && isLoginDatabaseError(rejection.status, rejection.body);
      if (
        rejection &&
        !isRetryableHttpStatus(rejection.status) &&
        !(databaseError && attempt < maxAttempts)
      ) {
        throw new Error(
          `[globalSetup] Login for ${role} (ENV=${config.env}) was rejected with HTTP ${rejection.status}: ${rejection.body}. ` +
            `Not retried (ADR 0014 §1; ADR 0017 allows only the 000004 "Database error" answer, ${maxAttempts - 1} extra attempts).`
        );
      }
      if (attempt < maxAttempts) {
        // ADR 0030: the wait follows the shared policy (the answer's Retry-After, else backoff with jitter), never under the old 5 s
        // (this is the run's one, most consequential login) and counted as layer "login".
        const waitMs = Math.max(5000, backoffMs(attempt, parseRetryAfterMs(rejection?.retryAfter, Date.now()), Math.random));
        observePressure({ type: 'transient', layer: 'login', label: `browser login ${role}`, status: rejection?.status ?? null, attempt, waitMs });
        console.log(`[globalSetup] Retrying in ${(waitMs / 1000).toFixed(1)} seconds...`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    } finally {
      if (succeeded) {
        // WHY: discard — nothing went wrong, no point keeping the trace
        await context.tracing.stop().catch(() => null);
      } else {
        const tracePath = path.join(
          GLOBAL_SETUP_TRACE_DIR,
          `${role}-attempt${attempt}-${Date.now()}.zip`
        );
        await context.tracing
          .stop({ path: tracePath })
          .then(() => console.log(`[globalSetup] Trace saved: ${tracePath}`))
          .catch((traceError) =>
            console.warn(`[globalSetup] Could not save trace for ${role}: ${String(traceError)}`)
          );
      }
      await context.close();
      releaseLoginSlot();
    }
  }

  throw new Error(
    `GlobalSetup failed after 3 attempts — environment may be unreachable. ` +
      `Role: ${role}, ENV: ${config.env}. Last error: ${String(lastError)}`
  );
}

export default globalSetup;
