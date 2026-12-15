/**
 * Offline proof of the shared/exclusive list-preference lock (src/utils/listPreferenceLock.ts, KI-59) on a FAKE CLOCK: mutual exclusion, a reader
 * waits for a writer, a writer waits for running readers and blocks late ones, a crashed holder is reclaimed, a holder that keeps heartbeating is
 * never reclaimed, every wait ends inside its budget (a hang is detected, not waited for), and the lock cannot form a cycle with the form-field lock.
 *
 * The REAL lock runs on a temp directory. Time is virtual: Date.now, setTimeout, setInterval and the file modification times the lock reads for its
 * staleness rules are all driven by one counter, so a 10 minute budget or a 90 s stale timer costs milliseconds. Nothing here touches Kylas.
 *
 * Run: npm run check:list-preference-lock
 */
process.env.ENV = 'qa';
for (const key of ['QA_APP_URL', 'QA_API_BASE_URL']) process.env[key] ||= 'http://127.0.0.1:1';
for (const key of ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'QA_RESTRICTED_EMAIL', 'QA_RESTRICTED_PASSWORD']) process.env[key] ||= 'offline-check';

import * as os from 'os';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const realFs = require('fs') as typeof import('fs');
const tmpRoot = realFs.mkdtempSync(path.join(os.tmpdir(), 'listlock-'));

// ── the fake clock ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
interface Timer {
  id: number;
  at: number;
  fn: () => void;
  every?: number;
}
const START = 1_800_000_000_000;
const clock = { now: START, seq: 0, timers: [] as Timer[] };
const mtimes = new Map<string, number>();
const inTmp = (p: unknown): p is string => typeof p === 'string' && p.startsWith(tmpRoot);

Date.now = (): number => clock.now;
const addTimer = (fn: () => void, ms: number, every?: number): Timer => {
  const timer = { id: (clock.seq += 1), at: clock.now + Math.max(0, ms || 0), fn, every };
  clock.timers.push(timer);
  return timer;
};
const handle = (timer: Timer): NodeJS.Timeout => Object.assign(timer, { unref: () => timer, ref: () => timer, hasRef: () => false }) as unknown as NodeJS.Timeout;
(global as { setTimeout: unknown }).setTimeout = (fn: () => void, ms?: number): NodeJS.Timeout => handle(addTimer(fn, ms ?? 0));
(global as { setInterval: unknown }).setInterval = (fn: () => void, ms?: number): NodeJS.Timeout => handle(addTimer(fn, ms ?? 0, ms ?? 0));
const clearTimer = (t: NodeJS.Timeout | undefined): void => {
  clock.timers = clock.timers.filter((x) => x !== (t as unknown as Timer));
};
(global as { clearTimeout: unknown }).clearTimeout = clearTimer;
(global as { clearInterval: unknown }).clearInterval = clearTimer;

// The lock judges staleness by `now - mtime`: record the virtual time of every write under the temp root and report it as the mtime.
const origWrite = realFs.writeFileSync;
const origMkdir = realFs.mkdirSync;
const origStat = realFs.statSync;
(realFs as { writeFileSync: unknown }).writeFileSync = (file: unknown, ...rest: unknown[]): unknown => {
  const result = (origWrite as (...a: unknown[]) => unknown)(file, ...rest);
  if (inTmp(file)) mtimes.set(file, clock.now);
  return result;
};
(realFs as { mkdirSync: unknown }).mkdirSync = (dir: unknown, ...rest: unknown[]): unknown => {
  const result = (origMkdir as (...a: unknown[]) => unknown)(dir, ...rest);
  if (inTmp(dir)) mtimes.set(dir, clock.now);
  return result;
};
(realFs as { statSync: unknown }).statSync = (file: unknown, ...rest: unknown[]): unknown => {
  const stat = (origStat as (...a: unknown[]) => { mtimeMs: number })(file, ...rest);
  if (inTmp(file)) return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeMs: mtimes.get(file) ?? clock.now });
  return stat;
};

import { createListPreferenceLock } from '../src/utils/listPreferenceLock';
import { logger } from '../src/utils/logger';

const realImmediate = setImmediate;
const flush = (): Promise<void> => new Promise((resolve) => realImmediate(resolve));
const HORIZON_MS = 2 * 60 * 60 * 1000;

/** Runs `promise` to completion by advancing the fake clock to the next timer whenever everything else is idle. Throws on a hang. */
async function run<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  let value: T | undefined;
  let error: unknown;
  promise.then(
    (v) => {
      settled = true;
      value = v;
    },
    (e) => {
      settled = true;
      error = e;
    }
  );
  const deadline = clock.now + HORIZON_MS;
  while (true) {
    for (let i = 0; i < 5; i += 1) await flush();
    if (settled) break;
    const next = clock.timers.slice().sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!next) throw new Error('HANG: nothing is scheduled and the promise is still pending');
    if (next.at > deadline) throw new Error(`HANG: still pending ${Math.round(HORIZON_MS / 60000)} virtual minutes later`);
    clock.now = Math.max(clock.now, next.at);
    if (next.every !== undefined) next.at = clock.now + Math.max(1, next.every);
    else clock.timers = clock.timers.filter((t) => t !== next);
    next.fn();
  }
  if (error !== undefined) throw error;
  return value as T;
}

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total += 1;
  if (!ok) failed += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}\n`);
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let dirCount = 0;
const newLock = (waitBudgetMs?: number) => {
  dirCount += 1;
  return createListPreferenceLock('k', { rootDir: path.join(tmpRoot, `d${dirCount}`), waitBudgetMs });
};
const seconds = (ms: number): number => Math.round(ms / 1000);
const msg = (p: Promise<unknown>): Promise<string> => p.then(() => 'got it', (e: Error) => e.message);

async function main(): Promise<void> {
  logger.info = () => undefined;
  logger.warn = (() => undefined) as typeof logger.warn;

  // M1: a mixed crowd never breaks the invariant, whatever the order, including holds far longer than the 90 s stale timer (heartbeats keep them)
  for (const seed of [1, 2, 3, 4]) {
    const lock = newLock(600_000);
    let readers = 0;
    let writers = 0;
    let violated = '';
    let maxReaders = 0;
    let done = 0;
    let rnd = seed * 9301;
    const next = (): number => (rnd = (rnd * 49297 + 233280) % 233280) / 233280;
    const jobs = Array.from({ length: 14 }, (_, i) => ({
      mode: (i % 4 === 3 ? 'exclusive' : 'shared') as 'shared' | 'exclusive',
      hold: 5_000 + Math.floor(next() * (seed === 4 ? 200_000 : 40_000)),
      start: Math.floor(next() * 30_000),
    }));
    await run(
      Promise.all(
        jobs.map(async (job, i) => {
          await sleep(job.start);
          const release = await lock.acquire(job.mode, `job${i}`);
          if (job.mode === 'exclusive') {
            writers += 1;
            if (writers > 1 || readers > 0) violated = `writer job${i} with ${writers} writer(s) and ${readers} reader(s)`;
          } else {
            readers += 1;
            maxReaders = Math.max(maxReaders, readers);
            if (writers > 0) violated = `reader job${i} while a writer holds the lock`;
          }
          await sleep(job.hold);
          if (job.mode === 'exclusive') writers -= 1;
          else readers -= 1;
          release();
          done += 1;
        })
      )
    );
    check(violated === '' && done === jobs.length, `M1 seed ${seed}: 10 readers and 4 writers in random order${seed === 4 ? ' with holds up to 200 s' : ''}: 14 of 14 finish, never a writer with another holder`, violated);
    check(maxReaders >= 2, `M1 seed ${seed}: readers do share the lock (${maxReaders} at once)`);
  }

  // M2: a reader waits for a running writer and gets in after it releases
  {
    const lock = newLock(600_000);
    const t0 = clock.now;
    const releaseWriter = await run(lock.acquire('exclusive', 'writer'));
    let readerAt = -1;
    const reader = lock.acquire('shared', 'reader').then((release) => {
      readerAt = clock.now - t0;
      return release;
    });
    await run(sleep(30_000));
    check(readerAt === -1, 'M2 a reader that arrives while the writer holds the lock does not enter (30 s later it still waits)');
    releaseWriter();
    const releaseReader = await run(reader);
    check(readerAt >= 30_000 && readerAt < 31_000, `M2 it enters within one poll after the writer releases (${seconds(readerAt)} s)`, String(readerAt));
    releaseReader();
  }

  // M3: a writer waits for a running reader; a reader that arrives while the writer waits is held back too (no starvation); order reader, writer, late reader
  {
    const lock = newLock(600_000);
    const order: string[] = [];
    const releaseFirst = await run(lock.acquire('shared', 'reader-1'));
    const writer = lock.acquire('exclusive', 'writer').then((release) => {
      order.push('writer');
      return release;
    });
    await run(sleep(5_000));
    const late = lock.acquire('shared', 'reader-2').then((release) => {
      order.push('late reader');
      return release;
    });
    await run(sleep(60_000));
    check(order.length === 0, 'M3 for 60 s the writer waits for the running reader and the late reader waits for the writer');
    releaseFirst();
    const releaseWriter = await run(writer);
    check(order.join(',') === 'writer', 'M3 the writer enters as soon as the running reader is done, before the late reader', order.join(','));
    releaseWriter();
    (await run(late))();
    check(order.join(',') === 'writer,late reader', 'M3 the late reader enters after the writer');
  }

  // M4: two writers take turns
  {
    const lock = newLock(600_000);
    const order: string[] = [];
    const turn = async (name: string): Promise<void> => {
      const release = await lock.acquire('exclusive', name);
      order.push(`${name}+`);
      await sleep(20_000);
      order.push(`${name}-`);
      release();
    };
    await run(Promise.all([turn('a'), turn('b')]));
    check(/^(a\+ a- b\+ b-|b\+ b- a\+ a-)$/.test(order.join(' ')), 'M4 two writers never overlap', order.join(' '));
  }

  // M5: every wait ends inside the budget (600 s minus the 15 s margin) even behind a holder that keeps heartbeating forever
  {
    const lock = newLock(600_000);
    const releaseWriter = await run(lock.acquire('exclusive', 'stuck-writer'));
    const t0 = clock.now;
    const message = await run(msg(lock.acquire('shared', 'reader')));
    const waited = clock.now - t0;
    check(/reader "reader" waited/.test(message) && /stuck-writer/.test(message) && waited >= 584_000 && waited <= 587_000, `M5 a reader behind a writer that never releases fails by name after ${seconds(waited)} s (budget 600 s less the 15 s margin), naming the holder`, `${waited} ${message}`);
    releaseWriter();
    const releaseReader = await run(lock.acquire('shared', 'stuck-reader'));
    const t1 = clock.now;
    const message2 = await run(msg(lock.acquire('exclusive', 'writer')));
    check(/writer "writer" waited/.test(message2) && /stuck-reader/.test(message2) && clock.now - t1 <= 587_000, 'M5 a writer behind a reader that never releases fails by name, naming the reader, inside the budget', message2);
    const after = await run(lock.acquire('shared', 'next-reader'));
    check(typeof after === 'function', 'M5 a failed writer leaves no claim behind: the next reader enters at once');
    after();
    releaseReader();
  }

  // M6: a holder that crashed (no heartbeat for 90 s) is reclaimed; one that heartbeats is never reclaimed
  {
    const lock = newLock(600_000);
    const base = path.join(tmpRoot, `d${dirCount}`, 'k-list-prefs');
    realFs.mkdirSync(path.join(base, 'writer.lock'), { recursive: true });
    realFs.writeFileSync(path.join(base, 'writer.lock', 'holder.txt'), 'dead writer');
    mtimes.set(path.join(base, 'writer.lock', 'holder.txt'), clock.now);
    const t0 = clock.now;
    const release = await run(lock.acquire('shared', 'reader after crash'));
    const waited = clock.now - t0;
    check(waited >= 90_000 && waited < 92_000, `M6 a reader behind a crashed writer waits for the 90 s stale timer, then enters (${seconds(waited)} s)`, String(waited));
    release();
    realFs.mkdirSync(path.join(base, 'readers'), { recursive: true });
    realFs.writeFileSync(path.join(base, 'readers', 'dead-reader'), 'dead reader');
    mtimes.set(path.join(base, 'readers', 'dead-reader'), clock.now);
    const t1 = clock.now;
    (await run(lock.acquire('exclusive', 'writer after crashed reader')))();
    check(clock.now - t1 >= 90_000 && clock.now - t1 < 92_000, `M6 a writer behind a crashed reader waits for the 90 s stale timer, then enters (${seconds(clock.now - t1)} s)`);
    const live = await run(lock.acquire('exclusive', 'long writer'));
    let probeIn = false;
    const probe = lock.acquire('shared', 'probe').then((release) => {
      probeIn = true;
      return release;
    });
    await run(sleep(300_000));
    check(!probeIn, 'M6 a writer that keeps heartbeating for 300 s (more than 3 stale timers) is never reclaimed: the reader behind it still waits');
    live();
    (await run(probe))();
    check(probeIn, 'M6 and the reader enters once that writer releases');
  }

  // M7: the cycle with another lock. A holds the form-field lock and wants the list lock; B holds the list lock and wants the form-field lock.
  // Each waits for the other: the fake clock shows both end as NAMED failures at their budget, never a hang; and no spec may be able to do it (M8).
  {
    const listLock = newLock(600_000);
    const formLock = newLock(600_000);
    const releaseForm = await run(formLock.acquire('exclusive', 'A holds form'));
    const releaseList = await run(listLock.acquire('exclusive', 'B holds list'));
    const t0 = clock.now;
    const [a, b] = await run(Promise.all([msg(listLock.acquire('shared', 'A wants list')), msg(formLock.acquire('exclusive', 'B wants form'))]));
    check(/waited/.test(a) && /waited/.test(b) && clock.now - t0 <= 587_000, `M7 a deliberate cycle ends as two named failures after ${seconds(clock.now - t0)} s, not a hang`, `${a} | ${b}`);
    releaseForm();
    releaseList();
    // the same two tests with one agreed order (form first, then list) both finish
    let finished = 0;
    await run(
      Promise.all(
        ['one', 'two'].map(async (name) => {
          const form = await formLock.acquire('exclusive', `${name} form`);
          const list = await listLock.acquire('shared', `${name} list`);
          await sleep(10_000);
          list();
          form();
          finished += 1;
        })
      )
    );
    check(finished === 2, 'M7 with one agreed lock order (form first, then list) both tests finish');
  }

  // M8: no spec file can form that cycle: the list-preference fixture and a form-field lock are never used by one spec
  {
    const root = path.join(__dirname, '..', 'tests');
    const specs: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of realFs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) specs.push(full);
      }
    };
    walk(root);
    const both = specs.filter((file) => {
      if (/leadListPreferences\.ts$|formFieldLockFactory\.ts$|formFieldsTestLock\.ts$/.test(file)) return false;
      const src = realFs.readFileSync(file, 'utf8');
      return /leadListPreferences/.test(src) && /formFieldsTestLock|formFieldLockFactory|withLeadFormFieldLock/.test(src);
    });
    check(both.length === 0, 'M8 no spec uses both the list-preference fixture and a form-field lock', both.map((f) => path.relative(root, f)).join(', '));
    const listFile = realFs.readFileSync(path.join(root, 'ui', 'leads', 'leadListPreferences.ts'), 'utf8');
    check(/auto: true/.test(listFile) && /scope: 'test'/.test(listFile), 'M8 the list fixture is a test-scoped auto fixture: taken before the test body, never inside it');
  }

  realFs.rmSync(tmpRoot, { recursive: true, force: true });
  process.stdout.write(`\n${total - failed}/${total} checks passed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  process.stdout.write(`FAIL  the check itself crashed: ${String(error)}\n`);
  process.exit(1);
});
