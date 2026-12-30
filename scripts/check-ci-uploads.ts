/**
 * Offline guard for the artifact steps of the four sharded workflows (qa.yml, stage.yml, main.yml, sandbox.yml) and for the wiring of
 * the `rerun-failed` job in qa.yml, stage.yml and main.yml (rules W1-W9 below, ADR 0015).
 *
 * WHY (2026-12-08; one ETIMEDOUT on an actions/upload-artifact step turned a formFields job red after its tests passed, and the merge
 * reported the run INCOMPLETE): every upload must survive one network timeout, and the uploads the merge needs must still fail the job
 * when the second try fails too. The pattern, for every upload step of every job:
 *   U1  has an `id`, unique inside the job
 *   U2  has `continue-on-error: true` (a failed first try is not a failed job)
 *   U3  has `overwrite: true` (a repeat of the same name must be safe)
 *   U4  a MERGE INPUT (blob-report-*, misc-errors-*, rerun-blob-*, rerun-manifest-*) is followed at once by exactly one retry step:
 *       the same action, `if: always() && steps.<id>.outcome == 'failure'`, no `continue-on-error`, no `id`, the same `with:` block.
 *       If the retry fails too, the job fails (the merge needs the file). Every other upload (test results, capacity, field-config
 *       reset, session info, the HTML report, run-meta, rerun test results and misc errors) is diagnostic: no retry step.
 *   U5  a retry step belongs to a merge input: nothing else tests an upload's outcome
 *   U6  an inventory: the jobs that must upload do (a deleted upload step would otherwise pass every rule above)
 *   D1  every workflow downloads its `rerun-misc-errors-<suffix>` by `pattern` (zero matches end the step green; `name` made it red
 *       when the rerun uploaded nothing) and keeps `continue-on-error: true`
 *   R1  every workflow has the `rerun-failed` job (ADR 0015; off by default behind its repo variable, but the job must exist)
 *   Rerun wiring of qa.yml, stage.yml, main.yml (the job runs LAST, is off unless its own variable is 'on', and is bounded):
 *   W2  it `needs` every test job (core shards, shortcuts, formFields; qa and stage also renew-session)
 *   W3  `if` starts with !cancelled(), is behind `vars.RERUN_SHARD_<QA|STAGE|MAIN> == 'on'` (qa/stage: and a successful renew-session)
 *   W4  `timeout-minutes: 60` and `--global-timeout=2400000` on the rerun command
 *   W5  cap `vars.RERUN_MAX_TESTS_<QA|STAGE|MAIN> || '20'`
 *   W6  the blob download is the numeric core-shard pattern `blob-report-<suffix>-[0-9]*`
 *   W7  qa and stage enforce the job's own 75 min session window; main has no SESSION_ENFORCE_WINDOW (check:run-window)
 *   W8  reset-field-config and merge-and-report need it; no test job (plan, core shards, shortcuts, formFields) does
 *   W9  dev.yml and prod.yml have no rerun-failed job (smoke gate; read-only, shared account)
 * The workflow text is read line by line (no YAML library in this repo); `npm run check:ci-uploads` exits 1 on any violation.
 * The script also runs itself against mutated copies of the real files and fails if a mutation is NOT caught.
 */
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../src/utils/logger';

const WORKFLOWS_DIR = path.join(__dirname, '..', '.github', 'workflows');
export const WORKFLOWS = ['qa.yml', 'stage.yml', 'main.yml', 'sandbox.yml'];
const UPLOAD = 'actions/upload-artifact@';
const DOWNLOAD = 'actions/download-artifact@';
const MERGE_INPUT_PREFIXES = ['blob-report', 'misc-errors', 'rerun-blob', 'rerun-manifest'];

/** The upload steps a job must have (artifact name prefix), per job; sandbox's extra jobs are listed too. */
const INVENTORY: Record<string, string[]> = {
  'run-tests': ['blob-report', 'misc-errors', 'playwright-test-results', 'capacity'],
  'run-shortcuts-tests': ['blob-report', 'misc-errors', 'playwright-test-results', 'capacity'],
  'run-formfields-tests': ['blob-report', 'misc-errors', 'playwright-test-results', 'capacity'],
  'merge-and-report': ['playwright-report'],
};
// ADR 0015: the rerun shard is in all four workflows; qa, stage and sandbox also upload run-meta (it feeds the manual rerun-failed.yml, which has no main).
const RERUN_INVENTORY: Record<string, string[]> = {
  'rerun-failed': ['rerun-manifest', 'rerun-blob', 'rerun-misc-errors', 'rerun-test-results'],
};
const RUN_META_FILES = ['sandbox.yml', 'qa.yml', 'stage.yml'];
/** The artifact suffix of each workflow (blob-report-<suffix>-*, rerun-misc-errors-<suffix>). */
const SUFFIX: Record<string, string> = { 'qa.yml': 'qa', 'stage.yml': 'stage', 'main.yml': 'main', 'sandbox.yml': 'sandbox' };

export interface Violation {
  rule: string;
  where: string;
  message: string;
}

interface Step {
  line: number;
  fields: Map<string, string>;
  withLines: string[];
}

interface Job {
  name: string;
  steps: Step[];
}

/** Jobs and their steps, from the text (jobs at 2 spaces, steps at 6, step keys at 8, `with:` keys at 10). */
export function parseJobs(text: string): Job[] {
  const jobs: Job[] = [];
  let inJobs = false;
  let job: Job | undefined;
  let step: Step | undefined;
  let inWith = false;
  const lines = text.split('\n');
  lines.forEach((raw, index) => {
    if (/^jobs:\s*$/.test(raw)) {
      inJobs = true;
      return;
    }
    if (!inJobs) return;
    const jobMatch = /^  ([A-Za-z0-9_-]+):\s*$/.exec(raw);
    if (jobMatch) {
      job = { name: jobMatch[1], steps: [] };
      jobs.push(job);
      step = undefined;
      return;
    }
    if (!job) return;
    const stepStart = /^      - ([A-Za-z-]+):\s*(.*)$/.exec(raw);
    if (stepStart) {
      step = { line: index + 1, fields: new Map([[stepStart[1], stepStart[2].trim()]]), withLines: [] };
      job.steps.push(step);
      inWith = false;
      return;
    }
    if (!step) return;
    const field = /^        ([A-Za-z-]+):\s*(.*)$/.exec(raw);
    if (field) {
      step.fields.set(field[1], field[2].trim());
      inWith = field[1] === 'with';
      return;
    }
    if (inWith && /^ {10,}\S/.test(raw)) step.withLines.push(raw.trim());
    else if (inWith && /^\s*$/.test(raw)) return;
    else if (!/^\s*#/.test(raw) && /^\S|^ {0,8}\S/.test(raw)) inWith = false;
  });
  return jobs;
}

const withValue = (step: Step, key: string): string | undefined => {
  const line = step.withLines.find((l) => l.startsWith(`${key}:`));
  return line === undefined ? undefined : line.slice(key.length + 1).trim();
};
const isUpload = (step: Step): boolean => (step.fields.get('uses') ?? '').startsWith(UPLOAD);
/** The artifact name with any `-${{ ... }}` suffix removed: "blob-report-qa-${{ matrix.shard.shardId }}" -> "blob-report-qa". */
const baseName = (name: string): string => name.replace(/-?\$\{\{.*?\}\}/g, '').replace(/-$/, '');
const isMergeInput = (base: string): boolean => MERGE_INPUT_PREFIXES.some((p) => base === p || base.startsWith(`${p}-`));
const startsWithPrefix = (base: string, prefix: string): boolean => base === prefix || base.startsWith(`${prefix}-`);

// ---------------------------------------------------------------------------------------------------------------
// Rerun wiring (W1-W8): which workflow gets which switch, and whether it also renews the session first
// ---------------------------------------------------------------------------------------------------------------
interface Wiring {
  suffix: string;
  variable: string;
  maxVariable: string;
  renew: boolean;
}
const WIRING: Record<string, Wiring> = {
  'qa.yml': { suffix: 'qa', variable: 'RERUN_SHARD_QA', maxVariable: 'RERUN_MAX_TESTS_QA', renew: true },
  'stage.yml': { suffix: 'stage', variable: 'RERUN_SHARD_STAGE', maxVariable: 'RERUN_MAX_TESTS_STAGE', renew: true },
  'main.yml': { suffix: 'main', variable: 'RERUN_SHARD_MAIN', maxVariable: 'RERUN_MAX_TESTS_MAIN', renew: false },
};

function jobBlock(text: string, job: string): string {
  const start = text.indexOf(`\n  ${job}:\n`);
  if (start === -1) return '';
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}
const needsOf = (block: string): string[] => {
  const m = /\n    needs: \[([^\]]*)\]\n/.exec(block);
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};

function checkRerunWiring(file: string, text: string, add: (rule: string, where: string, message: string) => number): void {
  const w = WIRING[file];
  const job = jobBlock(text, 'rerun-failed');
  if (!w || !job) return; // R1 reports a missing job
  const needs = needsOf(job);
  const mustNeed = ['plan', 'run-tests', 'run-shortcuts-tests', 'run-formfields-tests', ...(w.renew ? ['renew-session'] : [])];
  for (const n of mustNeed) if (!needs.includes(n)) add('W2', 'rerun-failed', `does not need ${n} (needs: ${needs.join(', ') || 'nothing'}): it must run LAST, after every test job`);
  if (!/\n    if: \$\{\{ !cancelled\(\) && /.test(job)) add('W3', 'rerun-failed', 'the job `if` must start with !cancelled() (a failed shard is the reason it runs)');
  if (!job.includes(`vars.${w.variable} == 'on'`)) add('W3', 'rerun-failed', `the job is not behind vars.${w.variable} == 'on'`);
  if (w.renew && !job.includes("needs.renew-session.result == 'success'")) add('W3', 'rerun-failed', 'the job does not require a successful renew-session');
  if (!/\n    timeout-minutes: 60\n/.test(job)) add('W4', 'rerun-failed', 'the job timeout is not 60 minutes');
  if (!job.includes('--global-timeout=2400000')) add('W4', 'rerun-failed', 'the rerun command has no --global-timeout=2400000 (Playwright must stop itself before the job timeout)');
  if (!job.includes(`vars.${w.maxVariable} || '20'`)) add('W5', 'rerun-failed', `the cap is not vars.${w.maxVariable} || '20'`);
  if (!job.includes(`pattern: blob-report-${w.suffix}-[0-9]*`)) add('W6', 'rerun-failed', `the blob download is not the numeric core-shard pattern blob-report-${w.suffix}-[0-9]*`);
  if (w.renew) {
    if (!job.includes("SESSION_ENFORCE_WINDOW: '1'") || !job.includes("SESSION_MIN_REMAINING_FOR_RUN_MS: '4500000'")) {
      add('W7', 'rerun-failed', 'the rerun step must enforce its own 75 minute window (SESSION_MIN_REMAINING_FOR_RUN_MS 4500000 + SESSION_ENFORCE_WINDOW 1)');
    }
  } else if (job.includes('SESSION_ENFORCE_WINDOW')) {
    add('W7', 'rerun-failed', 'main.yml has no enforced window (check:run-window)');
  }
  for (const [name, why] of [['reset-field-config', 'it blanks account-wide limits: nothing may still be running'], ['merge-and-report', 'the report needs the rerun result']] as const) {
    if (!needsOf(jobBlock(text, name)).includes('rerun-failed')) add('W8', name, `does not need rerun-failed (${why})`);
  }
  for (const name of ['plan', 'run-tests', 'run-shortcuts-tests', 'run-formfields-tests']) {
    if (needsOf(jobBlock(text, name)).includes('rerun-failed')) add('W8', name, 'needs rerun-failed: the rerun would run before it');
  }
}

export function checkWorkflow(file: string, text: string): Violation[] {
  const violations: Violation[] = [];
  const add = (rule: string, where: string, message: string): number => violations.push({ rule, where: `${file}:${where}`, message });
  const jobs = parseJobs(text);
  const inventory: Record<string, string[]> = {
    ...INVENTORY,
    ...RERUN_INVENTORY,
    ...(RUN_META_FILES.includes(file) ? { 'merge-and-report': ['playwright-report', 'run-meta'] } : {}),
  };

  for (const job of jobs) {
    const ids = new Set<string>();
    const retried = new Set<number>();
    // a retry step is the upload right after another upload whose id its `if` tests; it is judged through that upload (U4)
    const isRetryOf = (i: number): boolean => {
      const first = job.steps[i - 1];
      const id = first?.fields.get('id');
      return i > 0 && isUpload(job.steps[i]) && !!first && isUpload(first) && !!id && (job.steps[i].fields.get('if') ?? '').includes(`steps.${id}.outcome`);
    };
    job.steps.forEach((step, i) => {
      if (!isUpload(step) || isRetryOf(i)) return;
      const where = `${job.name} line ${step.line}`;
      const name = withValue(step, 'name') ?? '';
      const base = baseName(name);
      const id = step.fields.get('id');
      if (!id) add('U1', where, `upload of "${name}" has no id`);
      else if (ids.has(id)) add('U1', where, `duplicate step id "${id}" in job ${job.name}`);
      else ids.add(id);
      if (step.fields.get('continue-on-error') !== 'true') add('U2', where, `upload of "${name}" lacks continue-on-error: true`);
      if (withValue(step, 'overwrite') !== 'true') add('U3', where, `upload of "${name}" lacks overwrite: true`);
      const next = job.steps[i + 1];
      const nextIsRetry = !!next && isRetryOf(i + 1);
      if (isMergeInput(base)) {
        if (!next || !nextIsRetry) {
          add('U4', where, `merge input "${name}" has no retry step right after it`);
          return;
        }
        retried.add(i + 1);
        if (next.fields.get('if') !== `always() && steps.${id}.outcome == 'failure'`) {
          add('U4', `${job.name} line ${next.line}`, `retry of "${name}": if must be exactly always() && steps.${id}.outcome == 'failure' (got "${next.fields.get('if')}")`);
        }
        if (next.fields.has('continue-on-error')) add('U4', `${job.name} line ${next.line}`, `retry of "${name}" has continue-on-error: the job would stay green when the merge input is lost`);
        if (next.fields.has('id')) add('U4', `${job.name} line ${next.line}`, `retry of "${name}" has an id: a retry is never retried`);
        if (next.withLines.join('\n') !== step.withLines.join('\n')) add('U4', `${job.name} line ${next.line}`, `retry of "${name}" does not repeat the same with: block`);
      } else if (nextIsRetry) {
        add('U4', where, `diagnostic upload "${name}" has a retry step: continue-on-error alone is the pattern for it`);
        retried.add(i + 1);
      }
    });
    job.steps.forEach((step, i) => {
      if (isUpload(step) && !isRetryOf(i) && (step.fields.get('if') ?? '').includes('.outcome')) {
        add('U5', `${job.name} line ${step.line}`, `an upload tests another step's outcome but follows no merge input`);
      }
    });
    const need = inventory[job.name];
    if (need) {
      const present = job.steps.filter(isUpload).map((s) => baseName(withValue(s, 'name') ?? ''));
      for (const prefix of need) {
        if (!present.some((b) => startsWithPrefix(b, prefix))) add('U6', job.name, `job ${job.name} has no upload of ${prefix}-*`);
      }
    }
  }

  if (!jobs.some((j) => j.name === 'rerun-failed')) add('R1', 'jobs', 'the workflow has no rerun-failed job');
  checkRerunWiring(file, text, add);
  {
    const suffix = SUFFIX[file];
    const merge = jobs.find((j) => j.name === 'merge-and-report');
    const rerunMisc = merge?.steps.filter((s) => (s.fields.get('uses') ?? '').startsWith(DOWNLOAD) && /rerun-misc-errors/.test(`${withValue(s, 'name') ?? ''}${withValue(s, 'pattern') ?? ''}`)) ?? [];
    if (rerunMisc.length !== 1) add('D1', 'merge-and-report', `expected exactly one download of rerun-misc-errors-${suffix}, found ${rerunMisc.length}`);
    for (const step of rerunMisc) {
      if (withValue(step, 'pattern') !== `rerun-misc-errors-${suffix}` || withValue(step, 'name') !== undefined) {
        add('D1', `merge-and-report line ${step.line}`, `the rerun misc-errors download must use \`pattern: rerun-misc-errors-${suffix}\` (not \`name\`): \`name\` is a red step when the rerun uploaded nothing`);
      }
      if (step.fields.get('continue-on-error') !== 'true') add('D1', `merge-and-report line ${step.line}`, 'the rerun misc-errors download must keep continue-on-error: true (the report is optional)');
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------------------------------------------
// Mutations: each takes the real text of a workflow and must make checkWorkflow report the named rule.
// ---------------------------------------------------------------------------------------------------------------

interface Mutation {
  name: string;
  rule: string;
  file: string;
  apply: (text: string) => string;
}

const replaceFirst = (text: string, from: RegExp | string, to: string): string => {
  if (!(typeof from === 'string' ? text.includes(from) : from.test(text))) throw new Error(`mutation does not apply: ${from}`);
  return text.replace(from, to);
};
const removeRetryOf = (id: string) => (text: string): string =>
  replaceFirst(text, new RegExp(`      # Same upload again[^\\n]*\\n      - name: Retry upload[^\\n]*\\n        if: always\\(\\) && steps\\.${id}\\.outcome == 'failure'\\n        uses: [^\\n]*\\n        with:\\n(?:          [^\\n]*\\n)+`), '');

export const MUTATIONS: Mutation[] = [
  { name: 'drop the id of a blob-report upload', rule: 'U1', file: 'qa.yml', apply: (t) => replaceFirst(t, /        id: upload_blob_report\n/, '') },
  { name: 'drop continue-on-error of a test-results upload', rule: 'U2', file: 'stage.yml', apply: (t) => replaceFirst(t, /(id: upload_test_results\n        if: always\(\)\n)        continue-on-error: true\n/, '$1') },
  { name: 'drop overwrite of a capacity upload', rule: 'U3', file: 'main.yml', apply: (t) => replaceFirst(t, /(name: capacity-main-\$\{\{ matrix\.shard\.shardId \}\}\n)          overwrite: true\n/, '$1') },
  { name: 'remove the retry of a misc-errors upload', rule: 'U4', file: 'qa.yml', apply: removeRetryOf('upload_misc_errors') },
  { name: 'retry condition without always()', rule: 'U4', file: 'stage.yml', apply: (t) => replaceFirst(t, /        if: always\(\) && steps\.upload_blob_report\.outcome == 'failure'/, "        if: steps.upload_blob_report.outcome == 'failure'") },
  { name: 'retry step with continue-on-error', rule: 'U4', file: 'main.yml', apply: (t) => replaceFirst(t, /(        if: always\(\) && steps\.upload_blob_report\.outcome == 'failure'\n)/, '$1        continue-on-error: true\n') },
  { name: 'retry uploads a different path', rule: 'U4', file: 'sandbox.yml', apply: (t) => replaceFirst(t, /(steps\.upload_blob_report\.outcome == 'failure'\n        uses: [^\n]*\n        with:\n          name: [^\n]*\n          overwrite: true\n)          path: blob-report\//, '$1          path: blob-report-x/') },
  { name: 'a retry on a diagnostic upload', rule: 'U4', file: 'qa.yml', apply: (t) => replaceFirst(t, /(id: upload_capacity\n(?:        [^\n]*\n)+)/, "$1      - uses: actions/upload-artifact@v6\n        if: always() && steps.upload_capacity.outcome == 'failure'\n        with:\n          name: x\n") },
  { name: 'delete the playwright-report upload', rule: 'U6', file: 'qa.yml', apply: (t) => replaceFirst(t, /      - uses: actions\/upload-artifact@v6\n        id: upload_playwright_report\n(?:        [^\n]*\n|          [^\n]*\n)+/, '') },
  { name: 'rerun misc-errors download by name again', rule: 'D1', file: 'sandbox.yml', apply: (t) => replaceFirst(t, /          pattern: rerun-misc-errors-sandbox/, '          name: rerun-misc-errors-sandbox') },
  { name: 'rerun misc-errors download by name (qa)', rule: 'D1', file: 'qa.yml', apply: (t) => replaceFirst(t, /          pattern: rerun-misc-errors-qa/, '          name: rerun-misc-errors-qa') },
  { name: 'remove the retry of the rerun blob upload (main)', rule: 'U4', file: 'main.yml', apply: removeRetryOf('upload_rerun_blob') },
  { name: 'delete the rerun-failed job (stage)', rule: 'R1', file: 'stage.yml', apply: (t) => replaceFirst(t, /\n  rerun-failed:\n/, '\n  rerun-failed-removed:\n') },
  { name: 'rerun-failed no longer waits for formFields (W2)', rule: 'W2', file: 'qa.yml', apply: (t) => replaceFirst(t, /(  rerun-failed:\n    name: [^\n]*\n    needs: \[[^\]]*), run-formfields-tests/, '$1') },
  { name: 'rerun switch always on (W3)', rule: 'W3', file: 'stage.yml', apply: (t) => replaceFirst(t, " && vars.RERUN_SHARD_STAGE == 'on'", '') },
  { name: 'no global timeout (W4)', rule: 'W4', file: 'main.yml', apply: (t) => replaceFirst(t, ' --global-timeout=2400000', '') },
  { name: 'cap back to 60 (W5)', rule: 'W5', file: 'qa.yml', apply: (t) => replaceFirst(t, "vars.RERUN_MAX_TESTS_QA || '20'", "vars.RERUN_MAX_TESTS_QA || '60'") },
  { name: 'main enforces the window (W7)', rule: 'W7', file: 'main.yml', apply: (t) => replaceFirst(t, "          SESSION_MIN_REMAINING_FOR_RUN_MS: '4500000'\n", "          SESSION_MIN_REMAINING_FOR_RUN_MS: '4500000'\n          SESSION_ENFORCE_WINDOW: '1'\n") },
  { name: 'reset no longer waits for the rerun (W8)', rule: 'W8', file: 'stage.yml', apply: (t) => replaceFirst(t, '    needs: [run-tests, run-formfields-tests, rerun-failed]\n', '    needs: [run-tests, run-formfields-tests]\n') },
  { name: 'formFields waits for the rerun (W8)', rule: 'W8', file: 'qa.yml', apply: (t) => replaceFirst(t, '    needs: [renew-session, run-tests, run-shortcuts-tests]\n', '    needs: [renew-session, run-tests, run-shortcuts-tests, rerun-failed]\n') },
  { name: 'delete the run-meta upload (qa)', rule: 'U6', file: 'qa.yml', apply: (t) => replaceFirst(t, /      - uses: actions\/upload-artifact@v6\n        id: upload_run_meta\n(?:        [^\n]*\n|          [^\n]*\n)+/, '') },
  { name: 'rerun misc-errors download loses continue-on-error', rule: 'D1', file: 'sandbox.yml', apply: (t) => replaceFirst(t, /(Download the rerun shard's misc-errors report\n)        continue-on-error: true\n/, '$1') },
];

function main(): void {
  const violations: Violation[] = [];
  const texts = new Map<string, string>();
  let uploads = 0;
  for (const file of WORKFLOWS) {
    const text = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
    texts.set(file, text);
    uploads += parseJobs(text).flatMap((j) => j.steps).filter(isUpload).length;
    violations.push(...checkWorkflow(file, text));
  }
  for (const file of ['dev.yml', 'prod.yml']) {
    if (fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8').includes('rerun-failed')) {
      violations.push({ rule: 'W9', where: file, message: 'has a rerun-failed job: dev (smoke gate) and prod (read-only, shared account) deliberately have none' });
    }
  }
  if (uploads === 0) violations.push({ rule: 'U0', where: 'all', message: 'no upload step found in any workflow: the reader is broken' });

  const missed: string[] = [];
  for (const m of MUTATIONS) {
    let mutated: string;
    try {
      mutated = m.apply(texts.get(m.file) as string);
    } catch (error) {
      missed.push(`${m.name}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const caught = checkWorkflow(m.file, mutated).some((v) => v.rule === m.rule);
    if (!caught) missed.push(`${m.name}: rule ${m.rule} did not fire on ${m.file}`);
  }

  for (const v of violations) logger.error(`[check-ci-uploads] ${v.rule} ${v.where}: ${v.message}`);
  for (const m of missed) logger.error(`[check-ci-uploads] mutation not caught — ${m}`);
  if (violations.length > 0 || missed.length > 0) process.exit(1);
  logger.success(`check-ci-uploads: ${uploads} upload step(s) in ${WORKFLOWS.length} workflows follow the pattern; the rerun-failed job of qa, stage and main runs last, is off by default and bounded (dev and prod have none); ${MUTATIONS.length} mutations each caught`);
}

if (require.main === module) main();
