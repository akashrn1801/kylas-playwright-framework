/**
 * Small pure checks for the helpers behind the run email (piece 3, 2026-11-26): outcome classification, module grouping, verdict and colour
 * rules, branch advice, capacity colour rules, run-time lines, wording helpers. No rendering, no files, no network.
 * Run: npm run check:email-units
 */
import { classifyTest, JsonTest } from '../src/notifications/RerunResults';
import { deriveModuleFromFile, FLAKY_BUDGET, ParsedReport } from '../src/notifications/ReportParser';
import { moduleBaseline } from '../src/notifications/SuiteBaseline';
import { branchAdvice, computeOverallVerdict, HealthScore } from '../src/notifications/AutomationHealth';
import { capacityColour } from '../src/modules/setup/billing/capacity';
import { jenkinsRunStart, runTimesViolations, wholeRunStart } from '../src/notifications/RunTimes';
import { earliestValidTime, shardBalance } from '../src/notifications/JobStats';
import { classifyFailure } from '../src/notifications/FailureAnalyzer';
import { assessCauses, isCountMismatch } from '../src/notifications/FailureClassifier';
import { readSignatureRegistryStrict } from '../src/notifications/FailureSignatureLoader';
import type { TestResult } from '../src/notifications/ReportParser';
import { comparableHistory, RunHistoryRecord } from '../src/notifications/RunHistory';
import { be, hasHave, nounFor, plural, wasWere } from '../src/notifications/wording';

let failed = 0;
let total = 0;
const eq = (what: string, got: unknown, want: unknown): void => {
  total += 1;
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    failed += 1;
    process.stdout.write(`FAIL  ${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}\n`);
  }
};

// ── outcome classification (what a test's results mean) ──
const t = (status: string, results: string[], extra: Partial<JsonTest> = {}): JsonTest =>
  ({ projectName: 'chromium', expectedStatus: 'passed', annotations: [], status, results: results.map((r) => ({ status: r, duration: 1 })), ...extra } as unknown as JsonTest);
eq('classify: expected = passed', classifyTest(t('expected', ['passed'])).cls, 'passed');
eq('classify: flaky', classifyTest(t('flaky', ['failed', 'passed'])).cls, 'flaky');
eq('classify: unexpected = failed', classifyTest(t('unexpected', ['failed', 'failed'])).cls, 'failed');
eq('classify: timed out keeps its reason', classifyTest(t('unexpected', ['timedOut', 'timedOut'])), { cls: 'failed', reason: 'timedOut' });
eq('classify: deliberate skip', classifyTest(t('skipped', ['skipped'], { expectedStatus: 'skipped' })).cls, 'skipped');
eq('classify: skip annotation', classifyTest(t('skipped', ['skipped'], { annotations: [{ type: 'skip' }] } as Partial<JsonTest>)).cls, 'skipped');
eq('classify: serial dependent that did not run', classifyTest(t('skipped', ['skipped', 'skipped'])).cls, 'not-run');
eq('classify: cut off (interrupted)', classifyTest(t('skipped', ['interrupted'])), { cls: 'not-run', reason: 'cut off' });

// ── module grouping ──
eq('module: ui folder', deriveModuleFromFile('ui/leads/leads.spec.ts'), { name: 'Leads', type: 'UI' });
eq('module: rbac file', deriveModuleFromFile('rbac/leads.rbac.spec.ts'), { name: 'Leads', type: 'RBAC' });
eq('module: with the tests/ prefix', deriveModuleFromFile('tests/rbac/setup/billing/billing.rbac.spec.ts'), { name: 'Billing', type: 'RBAC' });
eq('module: Billing stays "Billing" under the setup folder (UI)', deriveModuleFromFile('tests/ui/setup/billing/billing.spec.ts'), { name: 'Billing', type: 'UI' });
eq('module: the setup folder itself is never a module name', deriveModuleFromFile('ui/setup/billing/billing.spec.ts', ['billing', 'leads']).name, 'Billing');
eq('module: formFields entity file', deriveModuleFromFile('ui/formFields/leadFieldLimits.spec.ts'), { name: 'Leads — Field Limits', type: 'UI' });
eq('module: formFields rbac file', deriveModuleFromFile('rbac/formFields/companyFormFields.rbac.spec.ts'), { name: 'Companies — Field Limits', type: 'RBAC' });
eq('module: hyphenated folder', deriveModuleFromFile('ui/call-logs/call-logs.spec.ts').name, 'Call-logs');
eq('module: login lives under Dashboard', deriveModuleFromFile('ui/dashboard/login.spec.ts').name, 'Dashboard');
eq('baseline: files add up per module and side', moduleBaseline({ 'ui/setup/billing/billing.spec.ts': 6, 'rbac/setup/billing/billing.rbac.spec.ts': 2, 'ui/formFields/leadFieldLimits.spec.ts': 3, 'ui/leads/leads.spec.ts': 40, 'ui/leads/more.spec.ts': 2 }), { 'UI:Billing': 6, 'RBAC:Billing': 2, 'UI:Leads — Field Limits': 3, 'UI:Leads': 42 });

// ── verdict and colour rules ──
const report = (o: Record<string, unknown> = {}): ParsedReport =>
  ({ total: 30, passed: 30, failed: 0, flaky: 0, skipped: 0, didNotRun: 0, ranOnlyOnRerun: 0, recoveredOnRerun: 0, finalPassed: 30, status: 'passed', firstRun: { passed: 30, failed: 0, flaky: 0 }, ...o } as unknown as ParsedReport);
const health = { label: 'Excellent', score: 100 } as unknown as HealthScore;
const verdictOf = (o: Record<string, unknown>, branch = 'sandbox'): string => { const v = computeOverallVerdict(report(o), health, null, null, null, branch); return `${v.verdict}/${v.bannerTone}`; };
eq('verdict: clean = clear green', verdictOf({}), 'clear/success');
eq('verdict: a failure = blocked red', verdictOf({ failed: 1 }), 'blocked/danger');
eq(`verdict: flaky at the budget (${FLAKY_BUDGET}) stays green`, verdictOf({ firstRun: { passed: 27, failed: 0, flaky: FLAKY_BUDGET } }), 'clear/success');
eq('verdict: flaky above the budget = amber', verdictOf({ firstRun: { passed: 26, failed: 0, flaky: FLAKY_BUDGET + 1 } }), 'caution/warning');
eq('verdict: a test that passed only on the rerun = amber', verdictOf({ recoveredOnRerun: 1 }), 'caution/warning');
eq('verdict: a test that did not run = amber', verdictOf({ didNotRun: 1 }), 'caution/warning');
eq('verdict: nothing selected = amber, never green', verdictOf({ total: 0, passed: 0, finalPassed: 0, firstRun: { passed: 0, failed: 0, flaky: 0 } }), 'caution/warning');
eq('verdict: nothing executed = blocked', verdictOf({ status: 'no-tests-executed' }), 'blocked/danger');
eq('verdict: capacity stop = blocked', computeOverallVerdict(report(), health, null, null, null, 'sandbox', { kind: 'no-records', message: 'x' }).verdict, 'blocked');
eq('verdict: renewal failure = blocked', computeOverallVerdict(report(), health, null, null, { cause: 'renew-session:failure' } as never, 'sandbox').verdict, 'blocked');

// ── branch advice ──
eq('advice: sandbox and feature branches go to a PR to dev', [branchAdvice('sandbox').next, branchAdvice('feature/x').next], ['PR to dev', 'PR to dev']);
eq('advice: the promotion chain', ['dev', 'qa', 'stage', 'prod'].map((b) => branchAdvice(b).next), ['promote to qa', 'promote to stage', 'promote to prod', 'promote to main']);
eq('advice: main and any other branch say deployment', [branchAdvice('main').next, branchAdvice('release/9').next, branchAdvice(undefined).next], ['Deployment', 'Deployment', 'Deployment']);
eq('advice: wording per state', [branchAdvice('dev').ready, branchAdvice('dev').notReady], ['Ready to promote to qa', 'Not ready to promote to qa']);

// ── capacity colour rules ──
eq('capacity: none left is red', capacityColour(0, 10000), 'red');
eq('capacity: below zero is red', capacityColour(-5, 10000), 'red');
eq('capacity: under the threshold is yellow', capacityColour(9999, 10000), 'yellow');
eq('capacity: at the threshold is green', capacityColour(10000, 10000), 'green');
eq('capacity: plenty is green', capacityColour(221689, 10000), 'green');

// ── run-time lines ──
eq('times: in order = no violation', runTimesViolations({ runStart: { iso: '2026-11-25T14:05:00Z', source: 'github-run' }, runEnd: '2026-11-25T16:36:00Z' }, '2026-11-25T14:08:52Z', '2026-11-25T16:32:18Z'), []);
eq('times: run start after tests start is reported', runTimesViolations({ runStart: { iso: '2026-11-25T14:20:00Z', source: 'github-run' }, runEnd: '2026-11-25T16:36:00Z' }, '2026-11-25T14:08:52Z', '2026-11-25T16:32:18Z').length, 1);
eq('times: unknown run start compares only the tests', runTimesViolations({ runStart: null, runEnd: '2026-11-25T16:36:00Z' }, '2026-11-25T14:08:52Z', '2026-11-25T16:32:18Z'), []);
eq('jenkins start: a number of milliseconds', jenkinsRunStart({ RUN_STARTED_AT_MS: '1764079500000' })?.source, 'jenkins-build');
eq('jenkins start: absent or not a number = null', [jenkinsRunStart({}), jenkinsRunStart({ RUN_STARTED_AT_MS: 'abc' }), jenkinsRunStart({ RUN_STARTED_AT_MS: '0' })], [null, null, null]);

// ── wording and plural helpers ──
eq('plural: 1 / 0 / 2', [plural(1, 'test'), plural(0, 'test'), plural(2, 'test')], ['1 test', '0 tests', '2 tests']);
eq('plural: irregular', [plural(1, 'retry', 'retries'), plural(3, 'retry', 'retries')], ['1 retry', '3 retries']);
eq('nounFor', [nounFor(1, 'test'), nounFor(2, 'test')], ['test', 'tests']);
eq('be / wasWere / hasHave', [be(1), be(2), wasWere(1), wasWere(0), hasHave(1), hasHave(3)], ['is', 'are', 'was', 'were', 'has', 'have']);

// ── the whole run's start (sandbox #268: the re-run attempt's start was shown as the run's) ──
eq('run start: a start after the first test becomes the first test', wholeRunStart({ iso: '2026-12-08T15:15:00.000Z', source: 'github-run' }, '2026-12-08T11:24:00.000Z'), { iso: '2026-12-08T11:24:00.000Z', source: 'tests-start' });
eq('run start: an earlier start is kept', wholeRunStart({ iso: '2026-12-08T11:20:00.000Z', source: 'github-run' }, '2026-12-08T11:24:00.000Z'), { iso: '2026-12-08T11:20:00.000Z', source: 'github-run' });
eq('run start: unknown stays unknown', wholeRunStart(null, '2026-12-08T11:24:00.000Z'), null);
eq('run start: the earlier of created_at and run_started_at', earliestValidTime(['2026-12-08T11:20:00Z', '2026-12-08T15:15:00Z']), '2026-12-08T11:20:00.000Z');
eq('run start: nothing parseable', earliestValidTime([null, 'x']), null);

// ── sandbox #268 reporting fixes: HTTP 429 is environment; a count mismatch is not blamed on a co-occurring HTTP 500 ──
{
  const registry = readSignatureRegistryStrict();
  const mk = (error: string, title = 'x'): TestResult => ({ title, status: 'failed', duration: 1, error, retries: 0, file: 'ui/shortcuts/shortcuts.spec.ts', allErrors: [], screenshotPaths: [] } as unknown as TestResult);
  const ctx = { previousRunFailedTitles: null, recurringFailures: [] };
  const label = (error: string, related: Array<Record<string, unknown>> = []): { label: string; evidence: string[] } => {
    const t = mk(error);
    return assessCauses([{ test: t, related: related as never }], registry, ctx).get(t)!;
  };
  eq('429: ForbiddenHome after start-up 429s is environment', label('The app showed ForbiddenHome after start-up 429s (/v1/entities/label 429) on all 3 of 3 attempts').label, 'environment-suspected');
  eq('429: an HTTP 429 error is environment', label('Request failed: HTTP 429 on POST /v1/leads').label, 'environment-suspected');
  eq('429: the rate-limit page is environment', label('x: the app is showing its rate-limit page ("Too many requests at once"), not the expected UI').label, 'environment-suspected');
  const perm = label('expected the new contact on the deal', [{ testTitle: 'x', statusCode: 404, method: 'PUT', url: 'https://h/v1/deals/9', apiErrorCode: '01001036' }]);
  eq('hint: 404 01001036 is noted as an ambiguous hint, never a cause', [perm.label, perm.evidence.some((e) => /01001036.*ambiguous, not used as evidence.*not a verdict/.test(e))], ['unclassified', true]);
  const mismatch = 'waitForReportTotalToMatchApi(lead): report shows 7 but the API shows [6, 6]';
  const withSeven = [{ testTitle: 'x', statusCode: 500, method: 'GET', url: 'https://h/v1/other/thing', apiErrorCode: '01403004' }];
  const a = label(mismatch, withSeven);
  eq('count mismatch: an unrelated HTTP 500 is not a cause', a.label, 'unclassified');
  eq('count mismatch: it is said to co-occur', a.evidence.some((e) => /co-occurred with the count mismatch, nothing shows it caused it/.test(e)), true);
  eq('count mismatch: the category is assertion, not api', classifyFailure(mk(mismatch), withSeven as never), 'assertion');
  eq('count mismatch: recognised', [isCountMismatch(mismatch), isCountMismatch('report shows 7, API shows 6 for window x'), isCountMismatch('HTTP 500')], [true, true, false]);
}

// ── Trend and New risk compare with the last run of the same selection, on any branch (sandbox #268) ──
{
  const rec = (branch: string, buildNumber: string, scope: string): RunHistoryRecord => ({ branch, buildNumber, scope, runSource: 'github-actions' } as unknown as RunHistoryRecord);
  const history = [rec('dev', '10', 'regression'), rec('sandbox', '11', 'smoke'), rec('qa', '12', 'regression'), rec('sandbox', '13', 'modules:UI:Leads')];
  const cur = rec('sandbox', '14', 'regression');
  eq('baseline: the last runs of the same scope, whatever the branch', comparableHistory(history, cur).map((r) => `${r.branch}#${r.buildNumber}`), ['dev#10', 'qa#12']);
  eq('baseline: another selection is never compared', comparableHistory(history, rec('sandbox', '14', 'smoke')).map((r) => r.buildNumber), ['11']);
}

// ── Shard balance compares only the shards that share the work (sandbox #271: the 2m 45s rerun job made 98% apart out of 5 shards) ──
{
  const MIN = 60_000;
  const job = (name: string, minutes: number) => ({ name, durationMs: Math.round(minutes * MIN) });
  const run271 = [
    job('playwright-selective (shard 1/5)', 130.6),
    job('playwright-selective (shard 2/5)', 97),
    job('playwright-selective (shard 3/5)', 92),
    job('playwright-selective (shard 4/5)', 69),
    job('playwright-selective (shard 5/5)', 49),
    job('playwright-rerun (failed+flaky)', 2.75),
    job('playwright-formFields (Leads)', 20),
    job('playwright-shortcuts', 6),
    job('merge reports', 3),
  ];
  const b = shardBalance(run271);
  eq('shard balance #271: the 5 selective shards only', b && { count: b.count, minMs: b.minMs, maxMs: b.maxMs, pct: Math.round(b.spread * 100) }, { count: 5, minMs: 49 * MIN, maxMs: Math.round(130.6 * MIN), pct: 62 });
  eq('shard balance: the full-suite shards (playwright-ci) count too, the rerun does not', shardBalance([job('playwright-ci (shard 1/3)', 60), job('playwright-ci (shard 2/3)', 54), job('playwright-rerun (failed+flaky)', 3)])?.count, 2);
  eq('shard balance: a manual rerun, formFields and shortcuts are not shards', shardBalance([job('playwright-manual-rerun (run 5)', 3), job('playwright-formFields (Leads)', 20), job('playwright-shortcuts', 9), job('playwright-selective (shard 1/1)', 40)]), null);
  eq('shard balance: even shards read 0% apart', shardBalance([job('playwright-selective (shard 1/2)', 30), job('playwright-selective (shard 2/2)', 30)])?.spread, 0);
}

process.stdout.write(failed === 0 ? `check:email-units — all ${total} checks pass\n` : `check:email-units — ${failed} of ${total} FAILED\n`);
process.exit(failed === 0 ? 0 : 1);
