/**
 * Offline guard for the Keyboard shortcuts CI stage (docs: the shortcuts stage runs after the core shards,
 * before the formFields stage; ADR 0021 for the module, the planner flag in scripts/plan-shards.ts).
 *
 * The stage is built in pieces: the planner flag `--split-stage-suites` removes the shortcuts files from the core
 * shards, a workflow job `run-shortcuts-tests` runs them. The two must always travel together, or a test runs twice
 * (core + stage) or nowhere. This script fails on every way they can drift apart:
 *
 *   a  a workflow WITH the job calls plan-shards.ts without --split-stage-suites (shortcuts would run twice)
 *   b  a workflow WITHOUT the job passes the flag (shortcuts would run nowhere)
 *   c  a Jenkinsfile passes the flag (Jenkins has no shortcuts stage, it keeps them in the core shards)
 *   d  the planner with the flag plus the stage's own paths is not exactly the full selection, for
 *      `--grep @regression` and for no arguments (nothing run twice, nothing dropped, no other file changes shard)
 *   e  the job graph is wrong: the formFields job does not need the shortcuts job, merge-and-report does not need
 *      it, or, on sandbox.yml, the shortcuts job does not need rerun-failed
 *   Additions to the list above, same family (drop them here if unwanted):
 *   e4 the shortcuts job does not need run-tests (it must run after the core shards)
 *   e5 the shortcuts job or the formFields job lost `!cancelled()` (a failed or skipped core/stage job must never
 *      suppress the next stage, ADR 0007)
 *   f  the merge job's verify-shard-completeness.sh call has no 4th argument (a crashed shortcuts job would not
 *      show as an incomplete run)
 *
 * Rules a, b, c, e, f read the workflow and Jenkinsfile text (like check-formfields-matrix-sync.ts) and are vacuous
 * while no workflow has the job: the script then says so and still checks the planner (d). Rule d runs the real
 * planner and `playwright --list` (needs the same env as `npm run check:test-counts`).
 *
 * Run via `npm run check:shortcuts-stage`. Exit code 1 on any violation.
 */
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from '../src/utils/logger';

const REPO_ROOT = path.join(__dirname, '..');
const STAGE_SUITES_PATH = path.join(REPO_ROOT, 'config/stageSuites.json');

export const WORKFLOWS = ['qa.yml', 'stage.yml', 'main.yml', 'sandbox.yml'];
export const SHORTCUTS_JOB = 'run-shortcuts-tests';
export const FLAG = '--split-stage-suites';
const FORMFIELDS_JOB = 'run-formfields-tests';
const MERGE_JOB = 'merge-and-report';
const CORE_JOB = 'run-tests';
const RERUN_JOB = 'rerun-failed';
const PLANNER_CALLS: string[][] = [['--grep', '@regression'], []];

export interface Violation {
  rule: string;
  where: string;
  message: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Text readers (workflows, Jenkinsfiles)
// ---------------------------------------------------------------------------------------------------------------

// Lines of a workflow with `\`-continued lines joined, comment-only lines dropped (a comment that mentions
// plan-shards.ts is not a call).
function logicalLines(text: string): string[] {
  const out: string[] = [];
  let pending = '';
  for (const raw of text.split('\n')) {
    const joined = pending ? `${pending} ${raw.trim()}` : raw;
    if (/\\\s*$/.test(joined)) {
      pending = joined.replace(/\\\s*$/, '').trimEnd();
      continue;
    }
    pending = '';
    if (/^\s*(#|\/\/|\*|\/\*)/.test(joined)) continue;
    out.push(joined);
  }
  if (pending) out.push(pending);
  return out;
}

interface JobBlock {
  name: string;
  lines: string[];
}

function readJobs(text: string): Map<string, JobBlock> {
  const jobs = new Map<string, JobBlock>();
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start < 0) return jobs;
  let current: JobBlock | null = null;
  for (const line of lines.slice(start + 1)) {
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (header) {
      current = { name: header[1], lines: [] };
      jobs.set(current.name, current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return jobs;
}

function stripComment(value: string): string {
  return value.replace(/\s+#.*$/, '').trim();
}

// `needs: a` / `needs: [a, b]` / a block list under `needs:`.
function jobNeeds(job: JobBlock): string[] {
  const idx = job.lines.findIndex((l) => /^ {4}needs:/.test(l));
  if (idx < 0) return [];
  const inline = stripComment(job.lines[idx].replace(/^ {4}needs:/, ''));
  if (inline.startsWith('[')) {
    return inline.replace(/^\[|\]$/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (inline) return [inline];
  const items: string[] = [];
  for (const line of job.lines.slice(idx + 1)) {
    const item = line.match(/^ {6}-\s*(\S+)/);
    if (!item) break;
    items.push(item[1]);
  }
  return items;
}

function jobIf(job: JobBlock): string {
  const line = job.lines.find((l) => /^ {4}if:/.test(l));
  return line ? stripComment(line.replace(/^ {4}if:/, '')) : '';
}

// ---------------------------------------------------------------------------------------------------------------
// Rules a, b, e, f (one workflow's text)
// ---------------------------------------------------------------------------------------------------------------

export function checkWorkflow(file: string, text: string): { hasJob: boolean; violations: Violation[] } {
  const violations: Violation[] = [];
  const jobs = readJobs(text);
  const shortcuts = jobs.get(SHORTCUTS_JOB);
  const hasJob = shortcuts !== undefined;

  const calls = logicalLines(text).filter((l) => /scripts\/plan-shards\.ts/.test(l));
  const flagged = calls.filter((l) => new RegExp(`(^|\\s)${FLAG}(\\s|$)`).test(l));
  if (hasJob) {
    if (calls.length === 0) {
      violations.push({ rule: 'a', where: file, message: `has a "${SHORTCUTS_JOB}" job but no plan-shards.ts call at all` });
    }
    if (flagged.length !== calls.length) {
      violations.push({
        rule: 'a',
        where: file,
        message: `has a "${SHORTCUTS_JOB}" job but ${calls.length - flagged.length} of ${calls.length} plan-shards.ts call(s) lack ${FLAG}: the shortcuts files would run in a core shard AND in the stage`,
      });
    }
  } else if (flagged.length > 0) {
    violations.push({
      rule: 'b',
      where: file,
      message: `passes ${FLAG} to plan-shards.ts but has no "${SHORTCUTS_JOB}" job: the shortcuts files would be removed from the core shards and run nowhere`,
    });
  }

  if (!shortcuts) return { hasJob, violations };

  const formFields = jobs.get(FORMFIELDS_JOB);
  if (!formFields) {
    violations.push({ rule: 'e', where: file, message: `has a "${SHORTCUTS_JOB}" job but no "${FORMFIELDS_JOB}" job to order after it` });
  } else {
    if (!jobNeeds(formFields).includes(SHORTCUTS_JOB)) {
      violations.push({ rule: 'e', where: file, message: `"${FORMFIELDS_JOB}" does not need "${SHORTCUTS_JOB}" (needs: ${jobNeeds(formFields).join(', ') || 'nothing'}): formFields would start beside the shortcuts stage` });
    }
    if (!jobIf(formFields).includes('!cancelled()')) {
      violations.push({ rule: 'e5', where: file, message: `"${FORMFIELDS_JOB}" no longer has \`!cancelled()\` in its if (found: "${jobIf(formFields) || 'none'}"): a failed or skipped shortcuts job would suppress formFields` });
    }
  }

  const merge = jobs.get(MERGE_JOB);
  if (!merge) {
    violations.push({ rule: 'e', where: file, message: `has a "${SHORTCUTS_JOB}" job but no "${MERGE_JOB}" job` });
  } else {
    if (!jobNeeds(merge).includes(SHORTCUTS_JOB)) {
      violations.push({ rule: 'e', where: file, message: `"${MERGE_JOB}" does not need "${SHORTCUTS_JOB}" (needs: ${jobNeeds(merge).join(', ') || 'nothing'}): the report could be merged before the stage finished` });
    }
    const verify = logicalLines(text).find((l) => /verify-shard-completeness\.sh/.test(l));
    const args = verify ? (verify.split('verify-shard-completeness.sh')[1].match(/"[^"]*"|\S+/g) ?? []) : [];
    if (args.length < 4) {
      violations.push({ rule: 'f', where: file, message: `the verify-shard-completeness.sh call has ${args.length} argument(s), the shortcuts stage needs a 4th (its expected report count)` });
    }
  }

  const shortcutsNeeds = jobNeeds(shortcuts);
  if (!shortcutsNeeds.includes(CORE_JOB)) {
    violations.push({ rule: 'e4', where: file, message: `"${SHORTCUTS_JOB}" does not need "${CORE_JOB}" (needs: ${shortcutsNeeds.join(', ') || 'nothing'}): it must run after the core shards` });
  }
  if (!jobIf(shortcuts).includes('!cancelled()')) {
    violations.push({ rule: 'e5', where: file, message: `"${SHORTCUTS_JOB}" has no \`!cancelled()\` in its if (found: "${jobIf(shortcuts) || 'none'}"): a failed core shard would suppress it` });
  }
  if (file === 'sandbox.yml' && !shortcutsNeeds.includes(RERUN_JOB)) {
    violations.push({ rule: 'e', where: file, message: `"${SHORTCUTS_JOB}" does not need "${RERUN_JOB}" (needs: ${shortcutsNeeds.join(', ') || 'nothing'}): the rerun must finish before the shortcuts stage starts` });
  }
  return { hasJob, violations };
}

// ---------------------------------------------------------------------------------------------------------------
// Rule c (a Jenkinsfile)
// ---------------------------------------------------------------------------------------------------------------

export function checkJenkinsfile(file: string, text: string): Violation[] {
  const hits = logicalLines(text).filter((l) => l.includes(FLAG));
  return hits.length === 0
    ? []
    : [{ rule: 'c', where: file, message: `passes ${FLAG} (${hits.length} line(s)): Jenkins has no shortcuts stage, so those 57 tests would run nowhere on Jenkins` }];
}

// ---------------------------------------------------------------------------------------------------------------
// Rule d (the real planner and `playwright --list`)
// ---------------------------------------------------------------------------------------------------------------

interface PlanShard {
  shardId: number;
  files: string[];
  testCount: number;
}

interface Plan {
  shards: PlanShard[];
  testCount: number;
}

function runPlanner(args: string[], withFlag: boolean): Plan {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-shortcuts-stage-'));
  const out = path.join(dir, 'github-output');
  try {
    const cmd = `npx ts-node scripts/plan-shards.ts ${withFlag ? `${FLAG} ` : ''}${args.join(' ')}`.trim();
    execSync(cmd, { cwd: REPO_ROOT, env: { ...process.env, GITHUB_OUTPUT: out }, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const values = new Map<string, string>();
    for (const line of fs.readFileSync(out, 'utf-8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) values.set(line.slice(0, eq), line.slice(eq + 1));
    }
    return { shards: JSON.parse(values.get('shards_json') ?? '[]') as PlanShard[], testCount: Number(values.get('test_count')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface ListSuite {
  specs?: { file?: string; tests?: unknown[] }[];
  suites?: ListSuite[];
}

// Same dotenv-banner-brace rule as plan-shards.ts's extractJson(): the JSON root starts a line.
function listFiles(args: string[]): Map<string, number> {
  const raw = execSync(`npx playwright test --project=chromium --list --reporter=json ${args.join(' ')}`, { cwd: REPO_ROOT, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const match = raw.match(/(?:^|\n)(\{[\s\S]*)/);
  if (!match) throw new Error(`no JSON in playwright --list output:\n${raw}`);
  const counts = new Map<string, number>();
  const walk = (suite: ListSuite): void => {
    for (const spec of suite.specs ?? []) if (spec.file) counts.set(spec.file, (counts.get(spec.file) ?? 0) + (spec.tests?.length ?? 0));
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const s of (JSON.parse(match[1]) as { suites?: ListSuite[] }).suites ?? []) walk(s);
  return counts;
}

function stageDirs(): string[] {
  const parsed = JSON.parse(fs.readFileSync(STAGE_SUITES_PATH, 'utf-8')) as Record<string, { uiDir: string; rbacDir: string }>;
  return Object.values(parsed).flatMap((e) => [e.uiDir, e.rbacDir]);
}

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

// Pure comparison of the plan without the flag, the plan with it and the stage's own selection (file -> tests).
export function comparePlans(label: string, without: Plan, withFlag: Plan, stage: Map<string, number>): Violation[] {
  const where = `plan-shards.ts ${label}`;
  const v = (message: string): Violation => ({ rule: 'd', where, message });
  const out: Violation[] = [];
  const filesOf = (p: Plan): string[] => p.shards.flatMap((s) => s.files);
  const dup = (files: string[]): string[] => files.filter((f, i) => files.indexOf(f) !== i);
  const withoutFiles = filesOf(without);
  const withFiles = filesOf(withFlag);
  const stageFiles = [...stage.keys()];

  if (dup(withoutFiles).length > 0) out.push(v(`the plan without the flag lists a file twice: ${dup(withoutFiles).join(', ')}`));
  if (dup(withFiles).length > 0) out.push(v(`the plan with the flag lists a file twice: ${dup(withFiles).join(', ')}`));
  if (stageFiles.length === 0) out.push(v('the stage selection (config/stageSuites.json dirs) lists no test: nothing would run in the stage'));

  const runTwice = stageFiles.filter((f) => withFiles.includes(f));
  if (runTwice.length > 0) out.push(v(`stage file(s) still in a core shard (would run twice): ${runTwice.join(', ')}`));
  const dropped = withoutFiles.filter((f) => !withFiles.includes(f) && !stage.has(f));
  if (dropped.length > 0) out.push(v(`file(s) removed from the core shards that the stage does not run (dropped): ${dropped.join(', ')}`));
  const invented = withFiles.filter((f) => !withoutFiles.includes(f));
  if (invented.length > 0) out.push(v(`file(s) in the flagged plan that the unflagged plan does not have: ${invented.join(', ')}`));
  const notInCore = stageFiles.filter((f) => !withoutFiles.includes(f));
  if (notInCore.length > 0) out.push(v(`stage file(s) that the unflagged plan does not contain, so the stage would run tests the core never ran: ${notInCore.join(', ')}`));

  const stageTests = sum([...stage.values()]);
  if (withFlag.testCount + stageTests !== without.testCount) {
    out.push(v(`test counts do not add up: flagged test_count ${withFlag.testCount} + stage ${stageTests} != unflagged test_count ${without.testCount}`));
  }
  if (withFlag.testCount !== sum(withFlag.shards.map((s) => s.testCount))) {
    out.push(v(`flagged test_count ${withFlag.testCount} != the sum of its shards (${sum(withFlag.shards.map((s) => s.testCount))})`));
  }
  if (withFlag.shards.length !== without.shards.length) {
    out.push(v(`shard count changed: ${without.shards.length} without the flag, ${withFlag.shards.length} with it`));
  }
  const shardOf = (p: Plan): Map<string, number> => new Map(p.shards.flatMap((s) => s.files.map((f) => [f, s.shardId] as const)));
  const before = shardOf(without);
  const after = shardOf(withFlag);
  const moved = [...after].filter(([f, id]) => before.get(f) !== undefined && before.get(f) !== id).map(([f, id]) => `${f} (${before.get(f)} -> ${id})`);
  if (moved.length > 0) out.push(v(`non-stage file(s) changed shard: ${moved.join(', ')}`));
  return out;
}

function checkPlanner(): { violations: Violation[]; summary: string[] } {
  const violations: Violation[] = [];
  const summary: string[] = [];
  const dirs = stageDirs();
  for (const args of PLANNER_CALLS) {
    const label = args.length > 0 ? args.join(' ') : '(no arguments)';
    const without = runPlanner(args, false);
    const withFlag = runPlanner(args, true);
    const stage = listFiles([...dirs, ...args]);
    violations.push(...comparePlans(label, without, withFlag, stage));
    summary.push(`${label}: core ${without.shards.map((s) => s.testCount).join('/')} (${without.testCount}) -> ${withFlag.shards.map((s) => s.testCount).join('/')} (${withFlag.testCount}) + stage ${sum([...stage.values()])} in ${stage.size} file(s)`);
  }
  return { violations, summary };
}

// ---------------------------------------------------------------------------------------------------------------

function main(): void {
  const violations: Violation[] = [];
  const withJob: string[] = [];

  for (const workflow of WORKFLOWS) {
    const result = checkWorkflow(workflow, fs.readFileSync(path.join(REPO_ROOT, '.github/workflows', workflow), 'utf-8'));
    if (result.hasJob) withJob.push(workflow);
    violations.push(...result.violations);
  }

  const jenkinsfiles = fs.readdirSync(REPO_ROOT).filter((n) => /^Jenkinsfile/.test(n)).sort();
  for (const file of jenkinsfiles) {
    violations.push(...checkJenkinsfile(file, fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8')));
  }

  const planner = checkPlanner();
  violations.push(...planner.violations);

  if (violations.length === 0) {
    const stageNote =
      withJob.length === 0
        ? 'no shortcuts stage in any workflow yet (none has a run-shortcuts-tests job, none passes the flag)'
        : `shortcuts stage in ${withJob.join(', ')}; the other workflows have none`;
    logger.success(`check-shortcuts-stage: ${stageNote}; ${jenkinsfiles.length} Jenkinsfile(s) pass no flag; planner split exact: ${planner.summary.join(' | ')}`);
    return;
  }

  logger.error(`check-shortcuts-stage: ${violations.length} violation(s):`);
  for (const violation of violations) logger.error(`  [rule ${violation.rule}] ${violation.where}: ${violation.message}`);
  process.exitCode = 1;
}

if (require.main === module) main();
