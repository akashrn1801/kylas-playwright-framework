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
 * Usage: npx ts-node scripts/plan-shards.ts [--tests-per-shard 125] [--split-stage-suites] [<extra playwright --list args, e.g. --grep @regression>]
 * Writes shard_total/shards_json/test_count to $GITHUB_OUTPUT when set
 * (mirrors the inline-bash "compute"/"decide" steps this replaces); prints
 * the same JSON to stdout otherwise, for local testing.
 *
 * --split-stage-suites (opt-in, default off; no caller passes it yet): for the
 * suites listed in config/stageSuites.json (today: shortcuts) that get their OWN
 * CI stage after the core shards. The planner packs EXACTLY as without the flag
 * (those files included, so no other file changes shard), then removes the stage's
 * files from their bins, recomputes each shard's testCount and test_count, and
 * keeps the shard ids. It fails loudly if a configured directory matches no
 * discovered file, a stage file is in no bin, or a bin ends up empty. Without the
 * flag nothing here runs and the output is unchanged. config/stageSuites.json is
 * NOT config/sharedConfigSuites.json: a stage suite is not a shared-config suite
 * (no account-wide state), and several consumers treat the shared file as
 * formFields-only. Jenkins never passes the flag, so it keeps these tests in core.
 */
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../src/utils/logger';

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

interface FileEntry {
  file: string;
  testCount: number;
}

interface Shard {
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

// `packed` is the plan exactly as binPack made it. Removes the stage's files from their bins and keeps every shard id and every other file where it was.
function splitStageSuiteFiles(
  packed: Shard[],
  included: FileEntry[],
  stagePrefixes: StageSuitePrefix[]
): { shards: Shard[]; testCount: number; fileCount: number; removed: FileEntry[] } {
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
  const removed = included.filter((e) => removedFiles.has(e.file));
  const countOf = new Map(included.map((e) => [e.file, e.testCount] as const));

  const inBins = packed.flatMap((shard) => shard.files).filter((file) => removedFiles.has(file));
  if (inBins.length !== removedFiles.size) {
    fail(
      `--split-stage-suites: ${removedFiles.size} stage file(s) were discovered but ${inBins.length} were found in the packed shards — a stage file is in no bin, or in two.`
    );
  }

  const shards: Shard[] = packed.map((shard) => {
    const kept = shard.files.filter((file) => !removedFiles.has(file));
    const goneTests = shard.files.filter((file) => removedFiles.has(file)).reduce((a, file) => a + (countOf.get(file) ?? 0), 0);
    return { shardId: shard.shardId, files: kept, testCount: shard.testCount - goneTests };
  });
  const emptyBins = shards.filter((shard) => shard.files.length === 0).map((shard) => shard.shardId);
  if (emptyBins.length > 0) {
    fail(
      `--split-stage-suites: shard(s) ${emptyBins.join(', ')} hold only stage files and would be empty — refusing to change the shard count silently.`
    );
  }
  return {
    shards,
    testCount: shards.reduce((a, shard) => a + shard.testCount, 0),
    fileCount: shards.reduce((a, shard) => a + shard.files.length, 0),
    removed,
  };
}

function parseArgs(argv: string[]): { testsPerShard: number; playwrightArgs: string[]; splitStageSuites: boolean } {
  let testsPerShard = 125;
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

// First-fit-decreasing bin packing, targeting `targetPerShard` tests/shard —
// same budget derivation as qa.yml's own top-of-file WHY comment (125,
// derived from real measured throughput). A single file whose own test count
// exceeds the target is never dropped or split — it's placed alone in its
// own (over-budget) shard, logged loudly, never silently absorbed elsewhere.
function binPack(entries: FileEntry[], targetPerShard: number): Shard[] {
  const sorted = [...entries].sort((a, b) => b.testCount - a.testCount);
  const shards: Omit<Shard, 'shardId'>[] = [];

  for (const entry of sorted) {
    const fit = shards.find((shard) => shard.testCount + entry.testCount <= targetPerShard);
    if (fit) {
      fit.files.push(entry.file);
      fit.testCount += entry.testCount;
      continue;
    }
    shards.push({ files: [entry.file], testCount: entry.testCount });
    if (entry.testCount > targetPerShard) {
      logger.warn(
        `[plan-shards] File ${entry.file} alone has ${entry.testCount} test(s), exceeding the ${targetPerShard}/shard target — placed in its own shard anyway (never dropped or split), but that shard's real runtime will exceed the norm.`
      );
    }
  }

  return shards.map((shard, i) => ({ shardId: i + 1, ...shard }));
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

  const packedShards = binPack(included, testsPerShard);
  const stageSplit = splitStageSuites ? splitStageSuiteFiles(packedShards, included, loadStageSuitePrefixes()) : null;
  const shards = stageSplit ? stageSplit.shards : packedShards;
  const totalTestCount = stageSplit ? stageSplit.testCount : included.reduce((a, e) => a + e.testCount, 0);
  const plannedFileCount = stageSplit ? stageSplit.fileCount : included.length;

  if (stageSplit) {
    logger.info(
      `[plan-shards] --split-stage-suites: packed ${packedShards.length} shard(s) as without the flag, then removed ${stageSplit.removed.length} stage file(s) / ${stageSplit.removed.reduce((a, e) => a + e.testCount, 0)} test(s) (config/stageSuites.json) — they run in their own stage, not in a core shard.`,
      stageSplit.removed.map((e) => e.file)
    );
  }

  logger.info(
    `[plan-shards] Planned ${shards.length} shard(s) for ${totalTestCount} test(s) across ${plannedFileCount} file(s) (target ~${testsPerShard}/shard):`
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

main();
