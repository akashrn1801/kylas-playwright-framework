/**
 * Replaces the "rest of suite" track's blind count-based `--shard=N/M` split
 * (qa.yml/stage.yml/main.yml/sandbox.yml) with a discovery-and-bin-pack
 * planner that keeps every spec FILE atomic — never split mid-file — unlike
 * Playwright's own internal splitter, which slices the discovered test list
 * purely by count with zero awareness of file boundaries. See
 * docs/known-issues/sharding-and-locks.md's file-atomic planner
 * entry for the full incident/design history this fixes (the
 * formFields cross-shard config-mutation race).
 *
 * WHY formFields (and any future shared-config suite) is EXCLUDED here, read
 * from a config FILE, never a CLI flag (2026-09-29, hardcoded original;
 * 2026-09-30, generalized to config/sharedConfigSuites.json — Part 2/E1 of
 * the contributor-guide-and-guardrails work, see docs/CONTRIBUTING_TESTS.md
 * §C): formFields keeps using its own separately-verified fixed 6-shard,
 * one-per-entity matrix (the `run-formfields-tests` job in every sharded
 * workflow) — that matrix was purpose-built and verified to solve the exact
 * cross-shard shared-config race this planner's own file-atomicity does NOT
 * by itself guarantee at the UI+RBAC-PAIR level (this planner guarantees one
 * FILE never splits across shards, not that two specific files always land
 * together). Reading the exclusion from a committed JSON file, rather than a
 * flag a caller could pass or omit, means no future workflow edit can
 * accidentally let a shared-config suite's files leak into this planner's
 * own bin-packing and get separated across shards again — the one failure
 * mode this whole file exists to prevent. The file is the single source of
 * truth for BOTH this exclusion and (checked by `npm run check:formfields-matrix-sync`)
 * the fixed formFields workflow matrix — not two independently-maintained lists
 * that could drift apart.
 *
 * Usage: npx ts-node scripts/plan-shards.ts [--tests-per-shard N (default SHARD_CAPACITY)] [--split-stage-suites] [<extra playwright --list args, e.g. --grep @regression>]
 * Writes shard_total/shards_json/test_count to $GITHUB_OUTPUT when set
 * (mirrors the inline-bash "compute"/"decide" steps this replaces); prints
 * the same JSON to stdout otherwise, for local testing.
 *
 * --split-stage-suites (opt-in, default off; qa, stage, main and sandbox pass it): for the suites listed in
 * config/stageSuites.json (today: shortcuts) that get their OWN CI stage after the core shards. Their files are taken
 * out of the selection BEFORE packing, so the core shards are balanced over the tests they really run (packing first
 * and removing afterwards left shard 1 with 54 fewer tests and shard 6 with 3, staging run 48043499497). It fails
 * loudly if a configured directory matches no discovered file or nothing is left to pack. Without the flag nothing
 * here runs and the output is unchanged. config/stageSuites.json is NOT config/sharedConfigSuites.json: a stage
 * suite is not a shared-config suite (no account-wide state), and several consumers treat the shared file as
 * formFields-only. Jenkins never passes the flag, so it keeps these tests in core.
 *
 * Balance: the only weight a spec file has offline is its test count (the repo keeps no per-file durations; the
 * capacity is "tests per shard from measured throughput", ADR 0003). Every run computes the shard count from the
 * real list: shards = ceil(tests / SHARD_CAPACITY) (never more than there are files); files then go largest first
 * into the lightest shard, so shards differ by at most the size of one small file. Capacity is a sizing target, not
 * a hard limit: a file is never split, so a shard may end a few tests above it.
 */
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../src/utils/logger';

// The one place the per-shard capacity lives (tests per shard, derived from measured throughput: ADR 0003, CI_PIPELINES.md).
// `--tests-per-shard` overrides it for a single call; nothing else hardcodes it.
export const SHARD_CAPACITY = 125;

interface SharedConfigSuiteEntry {
  description?: string;
  uiDir: string;
  rbacDir: string;
  entities: string[];
}

const SHARED_CONFIG_SUITES_PATH = path.join(__dirname, '../config/sharedConfigSuites.json');

// WHY a real fs.readFileSync + JSON.parse, not a require() of the JSON file
// (2026-09-30): keeps this script's own error message in control (a
// require() failure on malformed JSON produces a much less actionable
// stack trace) and keeps the read explicit/testable, matching this file's
// own existing "never silently guess" convention throughout.
function loadSharedConfigSuiteExclusionPrefixes(): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(SHARED_CONFIG_SUITES_PATH, 'utf-8');
  } catch (err) {
    fail(
      `Could not read ${SHARED_CONFIG_SUITES_PATH} — this planner requires it to exist (even as {} if there are genuinely zero shared-config suites to exclude). Error: ${(err as Error).message}`
    );
  }
  let parsed: Record<string, SharedConfigSuiteEntry>;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`${SHARED_CONFIG_SUITES_PATH} is not valid JSON: ${(err as Error).message}`);
  }
  const prefixes: string[] = [];
  for (const [name, entry] of Object.entries(parsed)) {
    if (!entry.uiDir || !entry.rbacDir) {
      fail(`${SHARED_CONFIG_SUITES_PATH}'s "${name}" entry is missing uiDir/rbacDir`);
    }
    // WHY stripping a leading "tests/" here, not stored pre-stripped in the
    // JSON: the JSON is meant to be human-readable/citable the same way
    // every doc in this repo already writes these paths (`tests/ui/...`),
    // but Playwright's own --list --reporter=json output reports file paths
    // relative to the tests ROOT (confirmed live: `ui/formFields/...`, not
    // `tests/ui/formFields/...`) — this is the one, explicit, commented
    // place that difference is bridged, not a silent assumption.
    for (const dir of [entry.uiDir, entry.rbacDir]) {
      const stripped = dir.replace(/^tests\//, '');
      prefixes.push(`${stripped.replace(/\/+$/, '')}/`);
    }
  }
  return prefixes;
}

/** config/fileDurations.json (written by `npm run generate:file-durations`): file -> { seconds, tests } measured in real runs; absent = count-based packing. */
export function loadFileDurations(): Map<string, { seconds: number; tests: number }> | undefined {
  const file = path.resolve(__dirname, '../config/fileDurations.json');
  if (!fs.existsSync(file)) return undefined;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { files?: Record<string, { seconds: number; tests: number }> };
  return new Map(Object.entries(parsed.files ?? {}));
}

export interface FileEntry {
  file: string;
  testCount: number;
}

export interface Shard {
  shardId: number;
  files: string[];
  testCount: number;
}

interface PlaywrightListSpec {
  file?: string;
  tests?: unknown[];
}

interface PlaywrightListSuite {
  specs?: PlaywrightListSpec[];
  suites?: PlaywrightListSuite[];
}

interface PlaywrightListReport {
  suites?: PlaywrightListSuite[];
}

function isSharedConfigSuiteFile(file: string, exclusionPrefixes: string[]): boolean {
  return exclusionPrefixes.some((prefix) => file.startsWith(prefix));
}

interface StageSuiteEntry {
  description?: string;
  uiDir: string;
  rbacDir: string;
}

interface StageSuitePrefix {
  suite: string;
  prefix: string;
}

const STAGE_SUITES_PATH = path.join(__dirname, '../config/stageSuites.json');

// Only read with --split-stage-suites. Same "tests/" stripping as the shared-config reader above: --list reports paths relative to the tests root.
function loadStageSuitePrefixes(): StageSuitePrefix[] {
  let parsed: Record<string, StageSuiteEntry>;
  try {
    parsed = JSON.parse(fs.readFileSync(STAGE_SUITES_PATH, 'utf-8'));
  } catch (err) {
    fail(`--split-stage-suites needs ${STAGE_SUITES_PATH} to exist and be valid JSON: ${(err as Error).message}`);
  }
  const prefixes: StageSuitePrefix[] = [];
  for (const [suite, entry] of Object.entries(parsed)) {
    if (!entry.uiDir || !entry.rbacDir) {
      fail(`${STAGE_SUITES_PATH}'s "${suite}" entry is missing uiDir/rbacDir`);
    }
    for (const dir of [entry.uiDir, entry.rbacDir]) {
      prefixes.push({ suite, prefix: `${dir.replace(/^tests\//, '').replace(/\/+$/, '')}/` });
    }
  }
  if (prefixes.length === 0) {
    fail(`${STAGE_SUITES_PATH} lists no stage suite, but --split-stage-suites was given`);
  }
  return prefixes;
}

// Takes the stage's files out of the selection; they run in their own stage, never in a core shard.
function removeStageSuiteFiles(included: FileEntry[], stagePrefixes: StageSuitePrefix[]): { kept: FileEntry[]; removed: FileEntry[] } {
  const removedFiles = new Set<string>();
  for (const { suite, prefix } of stagePrefixes) {
    const matches = included.filter((e) => e.file.startsWith(prefix));
    if (matches.length === 0) {
      fail(
        `--split-stage-suites: ${STAGE_SUITES_PATH}'s "${suite}" entry matches no discovered test file under "${prefix}" — a stale path, or a selection without these tests; refusing to guess.`
      );
    }
    matches.forEach((e) => removedFiles.add(e.file));
  }
  const kept = included.filter((e) => !removedFiles.has(e.file));
  if (kept.length === 0) {
    fail('--split-stage-suites: only stage files were selected, so no core shard would be left — refusing to guess.');
  }
  return { kept, removed: included.filter((e) => removedFiles.has(e.file)) };
}

function parseArgs(argv: string[]): { testsPerShard: number; playwrightArgs: string[]; splitStageSuites: boolean } {
  let testsPerShard = SHARD_CAPACITY;
  let splitStageSuites = false;
  const playwrightArgs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tests-per-shard') {
      const value = argv[i + 1];
      if (!value || Number.isNaN(Number(value)) || Number(value) <= 0) {
        throw new Error(`--tests-per-shard requires a positive numeric value, got: ${value}`);
      }
      testsPerShard = Number(value);
      i++;
    } else if (argv[i] === '--split-stage-suites') {
      splitStageSuites = true;
    } else {
      playwrightArgs.push(argv[i]);
    }
  }
  return { testsPerShard, playwrightArgs, splitStageSuites };
}

// WHY matching a '{' that STARTS A LINE, not just the first '{' anywhere
// (found empirically 2026-09-29, live-testing this exact function): dotenv
// v17 (config/config.ts's `dotenv.config()`) prints a startup banner line to
// stdout ahead of Playwright's own JSON reporter output, and that banner's
// own tip text can itself contain a literal, mid-sentence '{' — confirmed
// real: "◇ injected env (32) from .env // tip: ⌘ override existing {
// override: true }". A naive "first '{' anywhere" search matches THAT brace
// instead of the real JSON root, producing a "position 2" parse error
// (caught by direct testing, not assumed). Playwright's JSON reporter always
// writes its root object starting at column 0 of its own line — requiring
// the '{' be preceded by start-of-string or a newline reliably distinguishes
// the two, without needing to touch config.ts's own dotenv call (out of
// scope, high blast-radius per rule 9).
function extractJson(raw: string): string {
  const match = raw.match(/(?:^|\n)(\{[\s\S]*)/);
  if (!match) {
    throw new Error(`No JSON object found in playwright --list output. Full output:\n${raw}`);
  }
  return match[1];
}

function collectFileCounts(report: PlaywrightListReport): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (suite: PlaywrightListSuite): void => {
    for (const spec of suite.specs ?? []) {
      if (!spec.file) continue;
      const n = spec.tests?.length ?? 0;
      counts.set(spec.file, (counts.get(spec.file) ?? 0) + n);
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const project of report.suites ?? []) walk(project);
  return counts;
}

// shards = ceil(tests / capacity), at most one per file; each file, largest first, goes into the currently lightest shard
// (ties: the lowest id). A file whose own test count exceeds the capacity is never dropped or split — it ends up alone in
// an over-capacity shard, logged loudly.
// ADR 0030: with `seconds` (file -> measured seconds from config/fileDurations.json) files are packed by DURATION, not test count: a file's
// weight is its measured seconds, or, for a file never measured, its tests x the median seconds-per-test of the measured files. Without
// `seconds` (or with none matching) the packing is exactly the count-based one above. The shard COUNT stays ceil(tests / capacity).
export function binPack(entries: FileEntry[], capacity: number, seconds?: Map<string, { seconds: number; tests: number }>): Shard[] {
  const perTest = [...(seconds?.values() ?? [])].filter((d) => d.tests > 0).map((d) => d.seconds / d.tests).sort((a, b) => a - b);
  const median = perTest.length ? perTest[Math.floor(perTest.length / 2)] : 0;
  const weight = (e: FileEntry): number => (median > 0 ? (seconds?.get(e.file)?.seconds ?? e.testCount * median) : e.testCount);
  const sorted = [...entries].sort((a, b) => weight(b) - weight(a) || b.testCount - a.testCount || a.file.localeCompare(b.file));
  const total = sorted.reduce((a, e) => a + e.testCount, 0);
  const shardCount = Math.max(1, Math.min(Math.ceil(total / capacity), sorted.length));
  const shards: Shard[] = Array.from({ length: shardCount }, (_, i) => ({ shardId: i + 1, files: [], testCount: 0 }));
  const load = shards.map(() => 0);
  for (const entry of sorted) {
    let lightest = 0;
    for (let i = 1; i < shards.length; i++) if (load[i] < load[lightest]) lightest = i;
    shards[lightest].files.push(entry.file);
    shards[lightest].testCount += entry.testCount;
    load[lightest] += weight(entry);
  }
  if (sorted.length > 0 && sorted[0].testCount > capacity) {
    logger.warn(
      `[plan-shards] File ${sorted[0].file} alone has ${sorted[0].testCount} test(s), exceeding the ${capacity}/shard capacity — placed in its own shard anyway (never dropped or split), but that shard's real runtime will exceed the norm.`
    );
  }
  return shards;
}

function fail(message: string): never {
  // WHY a raw process.stderr.write here, not logger.error (2026-09-29):
  // logger.* prefixes a timestamp/ANSI color code, which would break GitHub
  // Actions' `::error::`-prefix annotation recognition — this one line must
  // start the line exactly with `::error::`, mirroring the equivalent plain
  // `echo "::error::..."` convention already used in every bash "compute"/
  // "decide" step this script replaces.
  process.stderr.write(`::error::${message}\n`);
  process.exit(1);
}

function main(): void {
  const { testsPerShard, playwrightArgs, splitStageSuites } = parseArgs(process.argv.slice(2));
  const command = `npx playwright test --project=chromium --list --reporter=json ${playwrightArgs.join(' ')}`.trim();
  logger.info(`[plan-shards] Discovering tests: ${command}`);

  let rawOutput: string;
  try {
    rawOutput = execSync(command, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message: string };
    fail(
      `npx playwright test --list failed — cannot compute a shard plan. stdout:\n${execErr.stdout ?? ''}\nstderr:\n${execErr.stderr ?? execErr.message}`
    );
  }

  let report: PlaywrightListReport;
  try {
    report = JSON.parse(extractJson(rawOutput)) as PlaywrightListReport;
  } catch (err) {
    fail(`Could not parse playwright --list JSON output: ${(err as Error).message}. Raw output:\n${rawOutput}`);
  }

  const fileCounts = collectFileCounts(report);
  if (fileCounts.size === 0) {
    fail(
      `npx playwright test --list matched zero tests for target "${playwrightArgs.join(' ')}" — almost certainly a broken --grep/path, not a legitimately empty suite.`
    );
  }

  const exclusionPrefixes = loadSharedConfigSuiteExclusionPrefixes();
  const excluded: FileEntry[] = [];
  const included: FileEntry[] = [];
  for (const [file, testCount] of fileCounts) {
    (isSharedConfigSuiteFile(file, exclusionPrefixes) ? excluded : included).push({ file, testCount });
  }

  if (excluded.length > 0) {
    logger.info(
      `[plan-shards] Excluded ${excluded.length} shared-config-suite file(s) / ${excluded.reduce((a, e) => a + e.testCount, 0)} test(s) from bin-packing (config/sharedConfigSuites.json) — each uses its own separately-verified fixed matrix, never this planner.`,
      excluded.map((e) => e.file)
    );
  }

  if (included.length === 0) {
    fail(`After excluding shared-config suites, zero test files remain for target "${playwrightArgs.join(' ')}" — this planner has nothing to shard.`);
  }

  const stageSplit = splitStageSuites ? removeStageSuiteFiles(included, loadStageSuitePrefixes()) : null;
  const planned = stageSplit ? stageSplit.kept : included;
  const shards = binPack(planned, testsPerShard, loadFileDurations());
  const totalTestCount = planned.reduce((a, e) => a + e.testCount, 0);
  const plannedFileCount = planned.length;

  if (stageSplit) {
    logger.info(
      `[plan-shards] --split-stage-suites: removed ${stageSplit.removed.length} stage file(s) / ${stageSplit.removed.reduce((a, e) => a + e.testCount, 0)} test(s) (config/stageSuites.json) before packing — they run in their own stage, not in a core shard.`,
      stageSplit.removed.map((e) => e.file)
    );
  }

  logger.info(
    `[plan-shards] Planned ${shards.length} shard(s) for ${totalTestCount} test(s) across ${plannedFileCount} file(s) (capacity ${testsPerShard}/shard):`
  );
  for (const shard of shards) {
    logger.info(`  shard ${shard.shardId}: ${shard.testCount} test(s) across ${shard.files.length} file(s)`, shard.files);
  }

  const shardsJson = JSON.stringify(shards);
  const githubOutputPath = process.env.GITHUB_OUTPUT;
  if (githubOutputPath) {
    const lines = [`shard_total=${shards.length}`, `shards_json=${shardsJson}`, `test_count=${totalTestCount}`, ''].join('\n');
    fs.appendFileSync(githubOutputPath, lines);
    logger.info(`[plan-shards] Wrote shard_total/shards_json/test_count to ${githubOutputPath}`);
  } else {
    logger.warn('[plan-shards] GITHUB_OUTPUT not set — skipping output write (local/test invocation). Shard JSON:');
    logger.info(shardsJson);
  }
}

if (require.main === module) main();
