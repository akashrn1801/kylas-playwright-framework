/**
 * Offline guard for the artifact steps of the four sharded workflows (qa.yml, stage.yml, main.yml, sandbox.yml).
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
 *   D1  sandbox.yml downloads `rerun-misc-errors-sandbox` by `pattern` (zero matches end the step green; `name` made it red when the
 *       rerun uploaded nothing) and keeps `continue-on-error: true`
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
const SANDBOX_INVENTORY: Record<string, string[]> = {
  'rerun-failed': ['rerun-manifest', 'rerun-blob', 'rerun-misc-errors', 'rerun-test-results'],
  'merge-and-report': ['playwright-report', 'run-meta'],
};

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

export function checkWorkflow(file: string, text: string): Violation[] {
  const violations: Violation[] = [];
  const add = (rule: string, where: string, message: string): number => violations.push({ rule, where: `${file}:${where}`, message });
  const jobs = parseJobs(text);
  const inventory = file === 'sandbox.yml' ? { ...INVENTORY, ...SANDBOX_INVENTORY } : INVENTORY;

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

  if (file === 'sandbox.yml') {
    const merge = jobs.find((j) => j.name === 'merge-and-report');
    const rerunMisc = merge?.steps.filter((s) => (s.fields.get('uses') ?? '').startsWith(DOWNLOAD) && /rerun-misc-errors/.test(`${withValue(s, 'name') ?? ''}${withValue(s, 'pattern') ?? ''}`)) ?? [];
    if (rerunMisc.length !== 1) add('D1', 'merge-and-report', `expected exactly one download of rerun-misc-errors-sandbox, found ${rerunMisc.length}`);
    for (const step of rerunMisc) {
      if (withValue(step, 'pattern') !== 'rerun-misc-errors-sandbox' || withValue(step, 'name') !== undefined) {
        add('D1', `merge-and-report line ${step.line}`, 'the rerun misc-errors download must use `pattern: rerun-misc-errors-sandbox` (not `name`): `name` is a red step when the rerun uploaded nothing');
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

const replaceFirst = (text: string, from: RegExp, to: string): string => {
  if (!from.test(text)) throw new Error(`mutation does not apply: ${from}`);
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
  logger.success(`check-ci-uploads: ${uploads} upload step(s) in ${WORKFLOWS.length} workflows follow the pattern; ${MUTATIONS.length} mutations each caught`);
}

if (require.main === module) main();
