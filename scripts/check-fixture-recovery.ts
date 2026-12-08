/**
 * Offline guard for the product-fixture 001002 recovery in src/auth/globalSetup.ts (KI-92, hardened, root cause not confirmed).
 * Runs the real `createFixtureRecovering` / `isFixtureTokenRefusal` against fake responses (no network, no browser):
 *
 *   a  the exact answer of sandbox run 48043499497 shard 4 is recognised; a 500, a 429, another 400 code and the reference-data
 *      error are not
 *   b  a first success: nothing else is called
 *   c  001002, nothing written, token still accepted: one 1 s pause, no login, second create succeeds, one recovery event
 *   d  001002, nothing written, token rejected: one login, no pause, second create succeeds
 *   e  001002 but the product already exists, or the lookup cannot be made, or the token check throws: fails by name, no second create
 *   f  001002 twice: fails by name after exactly 2 creates
 *   g  any other failure is thrown at once, with no lookup and no second create
 *
 * Run via `npm run check:fixture-recovery` (needs the same env as `npm run check:test-counts`). Exit code 1 on any violation.
 */
import { createFixtureRecovering, FixtureRecoveryDeps, isFixtureTokenRefusal } from '../src/auth/globalSetup';
import { ProductFixtureRecord } from '../src/data/factories/productsAndServicesFactory';
import { logger } from '../src/utils/logger';

const REFUSAL =
  '[globalSetup] Fixture "adminActive" ("[QA-Auto] Ducati Monster ADM1796727218829") could not be created: HTTP 400 — ' +
  '{"code":"001002","message":"Uhoh! We are not able to recognize you. Please hit refresh and try again or contact support if you continue to encounter this error.","fieldErrors":[]}';
const RECORD = { key: 'adminActive', id: '1' } as unknown as ProductFixtureRecord;

interface Calls {
  create: number;
  nameExists: number;
  tokenAccepted: number;
  relogin: number;
  pauses: number[];
  recovery: string[];
}

function fakes(opts: {
  creates: Array<'ok' | string>;
  exists?: boolean | null | 'throws';
  accepted?: boolean | 'throws';
}): { deps: FixtureRecoveryDeps; calls: Calls } {
  const calls: Calls = { create: 0, nameExists: 0, tokenAccepted: 0, relogin: 0, pauses: [], recovery: [] };
  const deps: FixtureRecoveryDeps = {
    create: async () => {
      const next = opts.creates[Math.min(calls.create, opts.creates.length - 1)];
      calls.create++;
      if (next === 'ok') return RECORD;
      throw new Error(next);
    },
    nameExists: async () => {
      calls.nameExists++;
      if (opts.exists === 'throws') throw new Error('lookup down');
      return opts.exists === undefined ? false : opts.exists;
    },
    tokenAccepted: async () => {
      calls.tokenAccepted++;
      if (opts.accepted === 'throws') throw new Error('check down');
      return opts.accepted ?? true;
    },
    relogin: async () => {
      calls.relogin++;
    },
    pause: async (ms) => {
      calls.pauses.push(ms);
    },
    onRecovery: (detail) => {
      calls.recovery.push(detail);
    },
  };
  return { deps, calls };
}

async function run(deps: FixtureRecoveryDeps): Promise<{ record?: ProductFixtureRecord; error?: string }> {
  try {
    return { record: await createFixtureRecovering('adminActive', deps) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function main(): Promise<void> {
  const violations: string[] = [];
  const expect = (ok: boolean, message: string): void => {
    if (!ok) violations.push(message);
  };

  // a
  expect(isFixtureTokenRefusal(new Error(REFUSAL)), 'a: the real shard 4 answer is not recognised');
  expect(!isFixtureTokenRefusal(new Error(REFUSAL.replace('HTTP 400', 'HTTP 500'))), 'a: a 500 is taken for a refusal');
  expect(!isFixtureTokenRefusal(new Error(REFUSAL.replace('HTTP 400', 'HTTP 429'))), 'a: a 429 is taken for a refusal');
  expect(!isFixtureTokenRefusal(new Error(REFUSAL.replace('001002', '000004'))), 'a: another 400 code is taken for a refusal');
  expect(!isFixtureTokenRefusal(new Error('[globalSetup] Could not load product reference data — GET /products/layout?view=create returned HTTP 400')), 'a: the reference-data error is taken for a refusal');

  // b
  let f = fakes({ creates: ['ok'] });
  let r = await run(f.deps);
  expect(r.record === RECORD && f.calls.create === 1 && f.calls.nameExists === 0 && f.calls.tokenAccepted === 0 && f.calls.recovery.length === 0, 'b: a first success must call nothing else');

  // c
  f = fakes({ creates: [REFUSAL, 'ok'], exists: false, accepted: true });
  r = await run(f.deps);
  expect(r.record === RECORD, `c: expected the record, got ${r.error}`);
  expect(f.calls.create === 2 && f.calls.nameExists === 1 && f.calls.tokenAccepted === 1 && f.calls.relogin === 0 && f.calls.pauses.join() === '1000' && f.calls.recovery.length === 1, `c: wrong calls ${JSON.stringify(f.calls)}`);

  // d
  f = fakes({ creates: [REFUSAL, 'ok'], exists: false, accepted: false });
  r = await run(f.deps);
  expect(r.record === RECORD && f.calls.relogin === 1 && f.calls.pauses.length === 0 && f.calls.create === 2, `d: wrong outcome ${r.error ?? ''} ${JSON.stringify(f.calls)}`);

  // e
  for (const [label, o] of [
    ['the product already exists', { exists: true as const }],
    ['the lookup cannot be made', { exists: null }],
    ['the lookup throws', { exists: 'throws' as const }],
    ['the token check throws', { exists: false as const, accepted: 'throws' as const }],
  ] as const) {
    f = fakes({ creates: [REFUSAL, 'ok'], ...o });
    r = await run(f.deps);
    expect(r.error !== undefined && /adminActive/.test(r.error) && /001002/.test(r.error) && f.calls.create === 1 && f.calls.relogin === 0 && f.calls.pauses.length === 0, `e (${label}): must fail by name with exactly one create, got ${r.error ?? 'success'} ${JSON.stringify(f.calls)}`);
  }

  // f
  f = fakes({ creates: [REFUSAL], exists: false, accepted: true });
  r = await run(f.deps);
  expect(r.error !== undefined && /adminActive/.test(r.error) && /attempt 2\/2/.test(r.error) && f.calls.create === 2, `f: two refusals must fail after exactly 2 creates, got ${r.error ?? 'success'} (${f.calls.create} creates)`);

  // g
  for (const other of [
    '[globalSetup] Fixture "adminActive" ("x") could not be created: HTTP 400 — {"code":"001019","message":"permission"}',
    '[globalSetup] Fixture "adminActive" ("x") could not be created: HTTP 500 — boom',
  ]) {
    f = fakes({ creates: [other, 'ok'] });
    r = await run(f.deps);
    expect(r.error === other && f.calls.create === 1 && f.calls.nameExists === 0, `g: "${other.slice(-40)}" must be thrown at once unchanged, got ${r.error ?? 'success'}`);
  }

  if (violations.length === 0) {
    logger.success('check-fixture-recovery: 001002 recognised exactly; success calls nothing; accepted token = 1 s pause, rejected = login, both then 1 retry; existing/unprovable/throwing checks and a second 001002 fail by name after at most 2 creates; other errors pass through');
    return;
  }
  logger.error(`check-fixture-recovery: ${violations.length} violation(s):`);
  for (const v of violations) logger.error(`  ${v}`);
  process.exitCode = 1;
}

void main();
