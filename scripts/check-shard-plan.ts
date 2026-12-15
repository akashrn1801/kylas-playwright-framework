/**
 * Offline guard for the shard planner's sizing and balance (scripts/plan-shards.ts, ADR 0003, ADR 0023 amendment 2026-12-08).
 *
 * Rules, on the real planner code:
 *   1  shards = ceil(tests / capacity) from the list in front of it (never more than there are files), whatever
 *      the list is: 10 one-test files at capacity 2 give 5 shards, 20 give 10, 7 give 4 with the last shard holding 1
 *   2  no file is split or dropped or listed twice; a file larger than the capacity sits alone in its shard
 *   3  the real `--split-stage-suites --grep @regression` plan: shards = ceil(tests / SHARD_CAPACITY), no stage (shortcuts) file is
 *      in a core shard and every other file is in one. Balance: without config/fileDurations.json the shards differ by at most
 *      MAX_SPREAD tests; WITH it (ADR 0030) the planner balances measured seconds, so the shards' work (sum of file seconds, an
 *      unmeasured file = its tests x the median seconds per test) differs by at most MAX_SECONDS_SPREAD of the heaviest shard and
 *      the test-count spread is not limited (count and time pull apart on purpose)
 *
 * Rule 3 runs the real planner and `playwright --list` (needs the same env as `npm run check:test-counts`).
 * Run via `npm run check:shard-plan`. Exit code 1 on any violation.
 */
import { binPack, FileEntry, loadFileDurations, SHARD_CAPACITY } from './plan-shards';
import { listFiles, runPlanner, stageDirs } from './check-shortcuts-stage';
import { logger } from '../src/utils/logger';

export const MAX_SPREAD = 5;
export const MAX_SECONDS_SPREAD = 0.1;

interface PlannedShard {
  shardId: number;
  files: string[];
  testCount: number;
}

// Pure: what a plan must satisfy for `entries` (file -> tests) at `capacity`; `maxSpread` is only checked when given.
export function planViolations(
  label: string,
  entries: Map<string, number>,
  shards: PlannedShard[],
  capacity: number,
  maxSpread?: number,
  seconds?: Map<string, { seconds: number; tests: number }>
): string[] {
  const out: string[] = [];
  const total = [...entries.values()].reduce((a, b) => a + b, 0);
  const want = Math.max(1, Math.min(Math.ceil(total / capacity), entries.size));
  if (shards.length !== want) out.push(`${label}: ${shards.length} shard(s) for ${total} test(s) in ${entries.size} file(s) at capacity ${capacity}, expected ceil(tests/capacity) = ${want}`);
  const planned = shards.flatMap((s) => s.files);
  const twice = planned.filter((f, i) => planned.indexOf(f) !== i);
  if (twice.length > 0) out.push(`${label}: file(s) in more than one shard: ${twice.join(', ')}`);
  const missing = [...entries.keys()].filter((f) => !planned.includes(f));
  if (missing.length > 0) out.push(`${label}: file(s) in no shard: ${missing.join(', ')}`);
  const unknown = planned.filter((f) => !entries.has(f));
  if (unknown.length > 0) out.push(`${label}: planned file(s) that are not in the list: ${unknown.join(', ')}`);
  for (const shard of shards) {
    const sum = shard.files.reduce((a, f) => a + (entries.get(f) ?? 0), 0);
    if (sum !== shard.testCount) out.push(`${label}: shard ${shard.shardId} says ${shard.testCount} test(s) but its files hold ${sum}`);
    if (shard.files.length === 0) out.push(`${label}: shard ${shard.shardId} is empty`);
  }
  if (seconds && seconds.size > 0 && shards.length > 0) {
    const work = shardWork(entries, shards, seconds);
    const spread = (Math.max(...work) - Math.min(...work)) / Math.max(...work);
    if (spread > MAX_SECONDS_SPREAD) out.push(`${label}: shards carry ${work.map((w) => Math.round(w)).join('/')} measured seconds, a spread of ${Math.round(spread * 100)}% of the heaviest (limit ${Math.round(MAX_SECONDS_SPREAD * 100)}%)`);
  } else if (maxSpread !== undefined && shards.length > 0) {
    const counts = shards.map((s) => s.testCount);
    const spread = Math.max(...counts) - Math.min(...counts);
    if (spread > maxSpread) out.push(`${label}: shards hold ${counts.join('/')} test(s), a spread of ${spread} (limit ${maxSpread})`);
  }
  return out;
}

// Same weight rule as binPack: measured seconds, or tests x the median seconds per test for a file never measured.
export function shardWork(entries: Map<string, number>, shards: PlannedShard[], seconds: Map<string, { seconds: number; tests: number }>): number[] {
  const perTest = [...seconds.values()].filter((d) => d.tests > 0).map((d) => d.seconds / d.tests).sort((a, b) => a - b);
  const median = perTest.length ? perTest[Math.floor(perTest.length / 2)] : 0;
  return shards.map((s) => s.files.reduce((a, f) => a + (seconds.get(f)?.seconds ?? (entries.get(f) ?? 0) * median), 0));
}

const unitFiles = (n: number): FileEntry[] => Array.from({ length: n }, (_, i) => ({ file: `unit${i + 1}.spec.ts`, testCount: 1 }));
const toMap = (entries: FileEntry[]): Map<string, number> => new Map(entries.map((e) => [e.file, e.testCount] as const));

function checkSynthetic(): { violations: string[]; summary: string[] } {
  const violations: string[] = [];
  const summary: string[] = [];
  const expected: Array<[number, number, number[]]> = [
    [10, 5, [2, 2, 2, 2, 2]],
    [20, 10, Array(10).fill(2)],
    [7, 4, [2, 2, 2, 1]],
  ];
  for (const [tests, shardCount, sizes] of expected) {
    const entries = unitFiles(tests);
    const shards = binPack(entries, 2);
    const label = `${tests} one-test files, capacity 2`;
    violations.push(...planViolations(label, toMap(entries), shards, 2, 1));
    if (shards.length !== shardCount) violations.push(`${label}: expected ${shardCount} shards, got ${shards.length}`);
    if (shards.map((s) => s.testCount).join('/') !== sizes.join('/')) violations.push(`${label}: expected shards of ${sizes.join('/')}, got ${shards.map((s) => s.testCount).join('/')}`);
    summary.push(`${tests}@2 -> ${shards.map((s) => s.testCount).join('/')}`);
  }
  // A file above the capacity is never split or dropped; it sits alone (the others share what is left).
  const big: FileEntry[] = [{ file: 'big.spec.ts', testCount: 10 }, ...unitFiles(3)];
  const bigShards = binPack(big, 4);
  violations.push(...planViolations('one 10-test file + 3 one-test files, capacity 4', toMap(big), bigShards, 4));
  const bigShard = bigShards.find((s) => s.files.includes('big.spec.ts'));
  if (!bigShard || bigShard.files.length !== 1) violations.push('a file above the capacity does not sit alone in its shard');
  // Fewer files than the capacity asks for: one shard per file at most, never an empty shard.
  const few: FileEntry[] = [{ file: 'a.spec.ts', testCount: 9 }, { file: 'b.spec.ts', testCount: 9 }];
  violations.push(...planViolations('two 9-test files, capacity 2', toMap(few), binPack(few, 2), 2));
  return { violations, summary };
}

function checkReal(): { violations: string[]; summary: string } {
  const args = ['--grep', '@regression'];
  const plan = runPlanner(args, true);
  const stage = listFiles([...stageDirs(), ...args]);
  const planned = new Map<string, number>();
  for (const shard of plan.shards) for (const file of shard.files) planned.set(file, 0);
  const all = listFiles(args);
  const entries = new Map([...planned.keys()].map((f) => [f, all.get(f) ?? 0] as const));
  const violations = planViolations('real --split-stage-suites --grep @regression', entries, plan.shards, SHARD_CAPACITY, MAX_SPREAD, loadFileDurations());
  const inCore = [...stage.keys()].filter((f) => entries.has(f));
  if (inCore.length > 0) violations.push(`stage file(s) in a core shard: ${inCore.join(', ')}`);
  if (stage.size === 0) violations.push('the stage selection lists no test: nothing proves the shortcuts files stay out');
  return { violations, summary: `real @regression: ${plan.shards.length} shard(s) of ${plan.shards.map((s) => s.testCount).join('/')} (${plan.testCount} tests, ${planned.size} files) + stage ${[...stage.values()].reduce((a, b) => a + b, 0)} in ${stage.size} file(s)` };
}

// ADR 0030: duration weights. Two shards, files of equal test count but 10x different measured time: count packing puts the two slow files
// together by tie order, duration packing must split them; unmeasured files weigh tests x the median; no weights = unchanged count packing.
function checkWeighted(): string[] {
  const out: string[] = [];
  const entries: FileEntry[] = ['a', 'b', 'c', 'd'].map((f) => ({ file: `${f}.spec.ts`, testCount: 5 }));
  const seconds = new Map([
    ['a.spec.ts', { seconds: 1000, tests: 5 }],
    ['b.spec.ts', { seconds: 900, tests: 5 }],
    ['c.spec.ts', { seconds: 100, tests: 5 }],
    ['d.spec.ts', { seconds: 100, tests: 5 }],
  ]);
  const shards = binPack(entries, 10, seconds);
  const slowTogether = shards.some((s) => s.files.includes('a.spec.ts') && s.files.includes('b.spec.ts'));
  if (shards.length !== 2 || slowTogether) out.push(`weighted: the two slow files must be in different shards, got ${JSON.stringify(shards.map((s) => s.files))}`);
  const unmeasured = binPack([...entries, { file: 'e.spec.ts', testCount: 5 }], 10, seconds);
  if (unmeasured.reduce((n, s) => n + s.files.length, 0) !== 5) out.push('weighted: an unmeasured file was dropped');
  // The guard itself: a plan packed by COUNT must trip the seconds-spread rule on these weights, a plan packed by seconds must not.
  const map = toMap(entries);
  const byCount: PlannedShard[] = [{ shardId: 1, files: ['a.spec.ts', 'b.spec.ts'], testCount: 10 }, { shardId: 2, files: ['c.spec.ts', 'd.spec.ts'], testCount: 10 }];
  if (planViolations('count-packed', map, byCount, 10, undefined, seconds).length === 0) out.push('weighted: a plan that puts the two slow files together passed the seconds-spread rule');
  if (planViolations('seconds-packed', map, shards, 10, undefined, seconds).length > 0) out.push('weighted: the seconds-packed plan failed the seconds-spread rule');
  const plain = JSON.stringify(binPack(entries, 10));
  if (plain !== JSON.stringify(binPack(entries, 10, new Map()))) out.push('weighted: empty weights must equal the count-based plan');
  return out;
}

function main(): void {
  const synthetic = checkSynthetic();
  synthetic.violations.push(...checkWeighted());
  const real = checkReal();
  const violations = [...synthetic.violations, ...real.violations];
  if (violations.length === 0) {
    logger.success(`check-shard-plan: ${synthetic.summary.join(' | ')} | ${real.summary}`);
    return;
  }
  logger.error(`check-shard-plan: ${violations.length} violation(s):`);
  for (const v of violations) logger.error(`  ${v}`);
  process.exitCode = 1;
}

if (require.main === module) main();
