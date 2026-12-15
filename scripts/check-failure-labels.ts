/**
 * Offline regression check for the suspected-cause labels (src/notifications/FailureClassifier.ts + the tracked
 * registry src/notifications/failureSignatures.json). No network, no email, no clock-dependent assertions.
 *
 *   npm run check:failure-labels            # assertions only (exit 1 on any failure)
 *   npm run check:failure-labels -- --table # also print the label table of the replayed sandbox run
 *   npm run check:failure-labels -- --html  # also print the new HTML fragments for three cases
 *   npm run check:failure-labels -- --replay specs.json  # label table for a fixture: [{file,title,status,error,snippet?,misc?[]}]
 *
 * Synthetic data goes through the REAL ReportParser, FailureAnalyzer, FailureDetailBuilder, AutomationHealth and
 * EmailTemplate (the same functions NotificationService calls). No real misc-errors.json is used.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ReportParser, ParsedReport } from '../src/notifications/ReportParser';
import { passRatePercent } from '../src/notifications/RunHistory';
import { clusterFailures, normalizeTestTitle } from '../src/notifications/FailureAnalyzer';
import { enrichClusters, buildFlakyFailureDetails, EnrichedCluster, EnrichmentContext, FailureDetail } from '../src/notifications/FailureDetailBuilder';
import { computeHealthScore, computeOverallVerdict } from '../src/notifications/AutomationHealth';
import { EmailTemplate, EmailContext } from '../src/notifications/EmailTemplate';
import { computeNotificationDedupKey, NotificationInput } from '../src/notifications/NotificationService';
import { assessCauses, summarizeCauses, splitText, parseSignatureRegistry, EMPTY_REGISTRY, CauseAssessment, CauseSummary, SignatureRegistry } from '../src/notifications/FailureClassifier';
import { readSignatureRegistryStrict, loadSignatureRegistry } from '../src/notifications/FailureSignatureLoader';
import { MiscError, MiscErrorReport } from '../src/error-collector/ErrorCollector';
import { KnownIssueMatch, locateKnownIssues } from '../src/notifications/KnownIssuesIndex';
import { RerunSummary } from '../src/notifications/RerunSummary';

interface Spec {
  file: string;
  title: string;
  status: 'failed' | 'flaky';
  error: string;
  snippet?: string;
  misc?: Array<Partial<MiscError>>;
  knownIssue?: KnownIssueMatch;
}

const ROOT = path.resolve(__dirname, '..');
const out = (s: string): void => {
  process.stdout.write(`${s}\n`);
};
let failures = 0;
const check = (ok: boolean, what: string, detail = ''): void => {
  if (!ok) failures += 1;
  out(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && detail ? `\n      ${detail}` : ''}`);
};

const registry: SignatureRegistry = readSignatureRegistryStrict();

// ── registry hygiene ─────────────────────────────────────────────────────────────────────────────────────────────
function checkRegistry(): void {
  for (const s of registry.signatures) {
    const file = path.join(ROOT, s.kiFile);
    const exists = fs.existsSync(file);
    check(exists, `registry ${s.id}: kiFile exists (${s.kiFile})`);
    if (!exists) continue;
    const doc = fs.readFileSync(file, 'utf-8');
    if (/^KI-\d+$/.test(s.kiRef)) check(doc.includes(s.kiRef), `registry ${s.id}: ${s.kiFile} mentions ${s.kiRef}`);
    if (s.misc?.apiErrorCode) check(doc.includes(s.misc.apiErrorCode), `registry ${s.id}: ${s.kiFile} documents error code ${s.misc.apiErrorCode}`);
    check(/^\d{4}-\d{2}-\d{2}$/.test(s.added), `registry ${s.id}: added is an ISO date`);
    if (s.askKylasTeam) check(/^\d{4}-\d{2}-\d{2}$/.test(s.askKylasTeam.observed), `registry ${s.id}: askKylasTeam.observed is an ISO date`);
    if (s.errorPatterns) check(s.errorPatternNotes?.length === s.errorPatterns.length, `registry ${s.id}: one plain-language note per error pattern`);
  }
  check(
    registry.ambiguousCodes.some((a) => a.code === '01503001') && registry.ambiguousCodes.some((a) => a.code === '029003'),
    'registry lists 01503001 and 029003 as ambiguous codes'
  );
}

// ── synthetic pipeline through the real code ─────────────────────────────────────────────────────────────────────
interface Run {
  report: ParsedReport;
  details: FailureDetail[];
  flaky: FailureDetail[];
  misc: MiscErrorReport;
  ctxFor: (withCauses: boolean) => EmailContext;
  assessed: Map<unknown, CauseAssessment>;
  summary: CauseSummary;
  clusters: EnrichedCluster[];
}

function build(specs: Spec[], reg: SignatureRegistry = registry, expectedReason?: MiscError['expectedReason']): Run {
  const jsonSpecs = specs.map((s) => {
    const failing = { status: 'failed', duration: 1000, error: { message: s.error, stack: s.error, snippet: s.snippet }, errors: [{ message: s.error }] };
    const results = s.status === 'flaky' ? [failing, { status: 'passed', duration: 900 }] : [failing, failing];
    return { file: s.file, specs: [{ title: s.title, tests: [{ status: s.status === 'flaky' ? 'flaky' : 'unexpected', results }] }] };
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-labels-'));
  const jsonPath = path.join(dir, 'results.json');
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({
      config: { version: '1.60.0', workers: 1, projects: [{ name: 'chromium' }] },
      stats: { duration: 600000, startTime: '2026-10-15T06:00:00.000Z' },
      startTime: '2026-10-15T06:00:00.000Z',
      suites: [...jsonSpecs, { file: 'tests/ui/other/ok.spec.ts', specs: [{ title: 'a passing test', tests: [{ status: 'expected', results: [{ status: 'passed', duration: 500 }] }] }] }],
    })
  );
  const report = new ReportParser().parse(jsonPath);
  fs.rmSync(dir, { recursive: true, force: true });

  const errors: MiscError[] = [];
  for (const s of specs) {
    for (const m of s.misc ?? []) {
      errors.push({
        type: 'response-error',
        message: `HTTP ${m.statusCode} [${m.method ?? 'POST'}] ${m.url}`,
        method: 'POST',
        timestamp: '2026-10-15T06:01:00.000Z',
        env: 'staging',
        ...m,
        expectedReason: expectedReason ?? m.expectedReason,
        // Stored the way ErrorCollector stores it: testInfo.title with its tags.
        testTitle: `@regression ${s.title}`,
        testFile: s.file,
      } as MiscError);
    }
  }
  const misc: MiscErrorReport = {
    capturedAt: '2026-10-15T06:02:00.000Z',
    totalErrors: errors.length,
    unexpectedErrors: errors.filter((e) => !e.expectedReason).length,
    expectedRbacErrors: errors.filter((e) => e.expectedReason === 'rbac').length,
    expectedBackgroundNoiseErrors: errors.filter((e) => e.expectedReason === 'background-noise').length,
    byType: { 'response-error': errors.length },
    errors,
  };
  const enrichCtx: EnrichmentContext = {
    miscErrors: errors,
    previousRunFailedTitles: [specs[0]?.title ?? ''],
    recurringFailures: [],
    knownIssuesIndex: [],
    runSource: 'github-actions',
    buildUrl: 'https://example.invalid/run/1',
  };
  const used = new Set<string>();
  const clusters = enrichClusters(clusterFailures(report.failedTests, errors), enrichCtx, used);
  const flaky = buildFlakyFailureDetails(report.flakyTests, enrichCtx, used);
  const details = clusters.flatMap((c) => c.details);
  const all = [...details, ...flaky];
  const knownByTitle = new Map(specs.filter((s) => s.knownIssue).map((s) => [s.title, s.knownIssue!]));
  const assessed = assessCauses(
    all.map((d) => ({
      test: d.test,
      related: errors.filter((e) => e.testTitle !== undefined && normalizeTestTitle(e.testTitle) === normalizeTestTitle(d.test.title)),
      knownIssue: knownByTitle.get(d.test.title),
    })),
    reg,
    { previousRunFailedTitles: enrichCtx.previousRunFailedTitles, recurringFailures: [], shardCompleteness: null }
  );
  const summary = summarizeCauses(assessed.values(), reg, null);
  const health = computeHealthScore(report, null, misc, null, [], [], false);
  const verdict = computeOverallVerdict(report, health, null, null);
  const ctxFor = (withCauses: boolean): EmailContext => {
    for (const d of all) {
      if (withCauses) d.cause = assessed.get(d.test);
      else delete d.cause;
    }
    return {
      report, env: 'staging', branch: 'sandbox', buildNumber: '1', buildUrl: 'u', gitCommit: 'abc1234', triggeredBy: 't',
      // a fixed email time: without it Run Details says "email generated <now>" with seconds, so two renders a second apart differ (the flaky kill-switch check)
      runTimes: { runStart: null, runEnd: report.testsEnd },
      runSource: 'github-actions', miscErrors: misc, health, verdict, clusters, flakyFailureDetails: flaky,
      causeSummary: withCauses ? summary : undefined,
    } as EmailContext;
  };
  return { report, details, flaky, misc, ctxFor, assessed: assessed as Map<unknown, CauseAssessment>, summary, clusters };
}

const labelOf = (run: Run, title: string): CauseAssessment => {
  for (const [t, a] of run.assessed) if ((t as { title: string }).title === title) return a;
  throw new Error(`no assessment for ${title}`);
};

// ── the replay of sandbox run 38690038228 (shapes only) ──────────────────────────────────────────────────────────
const LOOKUP_ERR = (name: string): string =>
  `TimeoutError: locator.waitFor: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator('.is-invalid__option').filter({ hasText: /^\\s*${name}\\s*$/ }).first() to be visible`;
const NO_OPTIONS = 'Error: No Deal options found in dropdown';
const FIND_SNIPPET = '> 1691 |     const found = await this.retryFindDeal(name);';
const MEETING_ERR = (e: string): string => `Error: Validation errors found in meeting create form:\nError messages: ErrorInvalid ${e} summary response.✕`;
const m422 = (e: string): Array<Partial<MiscError>> => [
  { statusCode: 422, apiErrorCode: '01503001', apiErrorMessage: `Invalid ${e} summary response.`, url: 'https://api.example.invalid/v1/meetings', expectedReason: e === 'contact' || e === 'company' ? 'rbac' : undefined },
];

function replay(): Spec[] {
  const s: Spec[] = [];
  const mods = ['deals', 'companies', 'leads', 'quotations', 'productsAndServices'];
  for (let i = 0; i < 25; i++) {
    const mod = mods[i % mods.length];
    s.push({ file: `tests/rbac/${mod}.rbac.spec.ts`, title: `lookup after create ${i}`, status: i < 20 ? 'failed' : 'flaky', error: LOOKUP_ERR(`Rec ${i}`) });
  }
  const findMods = ['deals', 'companies', 'contacts', 'leads'];
  for (let i = 0; i < 12; i++) {
    s.push({ file: `tests/ui/${findMods[i % 4]}/${findMods[i % 4]}.spec.ts`, title: `find in list ${i}`, status: 'failed', error: 'Error: expect(received).toBeTruthy()\n\nReceived: false', snippet: FIND_SNIPPET });
  }
  const meetEntities = ['contact', 'lead', 'company', 'deal'];
  for (let i = 0; i < 11; i++) {
    const e = meetEntities[i % 4];
    s.push({ file: `tests/ui/meetings/meetings.spec.ts`, title: `meeting from ${e} ${i}`, status: 'failed', error: MEETING_ERR(e), misc: m422(e) });
  }
  for (let i = 0; i < 8; i++) s.push({ file: 'tests/rbac/call-logs.rbac.spec.ts', title: `call log phone dropdown ${i}`, status: 'failed', error: LOOKUP_ERR(`Phone ${i}`).replace(/\.filter\(\{[^}]*\}\)/, '') });
  for (let i = 0; i < 2; i++) s.push({ file: 'tests/ui/call-logs/call-logs.spec.ts', title: `call log deal options ${i}`, status: 'failed', error: NO_OPTIONS });
  for (let i = 0; i < 2; i++) {
    s.push({
      file: 'tests/rbac/call-logs.rbac.spec.ts', title: `call log 403 ${i}`, status: 'failed',
      error: "Error: Validation errors found in call log create form:\nError messages: ErrorUhoh! You don't seem to have the necessary permission",
      misc: [{ statusCode: 403, apiErrorMessage: 'no permission', url: 'https://api.example.invalid/call-logs/' }],
    });
  }
  for (let i = 0; i < 13; i++) s.push({ file: 'tests/ui/call-logs/call-logs.spec.ts', title: `call log flaky ${i}`, status: 'flaky', error: NO_OPTIONS });
  for (let i = 0; i < 2; i++) s.push({ file: 'tests/rbac/reports.rbac.spec.ts', title: `reports count ${i}`, status: 'flaky', error: NO_OPTIONS });
  return s;
}

const HTML_STRIP: RegExp[] = [
  /\s*<tr><td[^>]*><a id="section-suspected-environment"[\s\S]*?<\/td><\/tr>/g,
  /\s*<tr><td[^>]*><a id="section-failure-causes"[\s\S]*?<\/td><\/tr>/g,
  /<span style="[^"]*margin-left:4px;">[^<]*<\/span>/g,
  /\s*<div style="[^"]*"><strong style="[^"]*">Suspected cause[\s\S]*?<\/div>/g,
];
const normHtml = (h: string): string => HTML_STRIP.reduce((a, r) => a.replace(r, ''), h).replace(/Generated [^<·]*·/g, 'Generated ·').replace(/(Environment suspected, not the tests|Fix \d+ failing tests?)[^<]*/g, 'ACTION').replace(/\s+/g, ' ');
const fragments = (h: string): string[] => {
  const out: string[] = [];
  for (const r of HTML_STRIP) for (const m of h.match(r) ?? []) out.push(m.replace(/\s+/g, ' ').trim());
  return out;
};

// Computed fields that labels must never touch, for a before/after diff across code changes (--snapshot <file>).
function computedSnapshot(r: Run): unknown {
  const tpl = new EmailTemplate();
  const ctx = r.ctxFor(true);
  const input: NotificationInput = { jsonReportPath: 'x', env: 'staging', branch: 'sandbox', buildNumber: '1', buildUrl: 'u', gitCommit: 'abc1234', triggeredBy: 't', runSource: 'github-actions' };
  return {
    verdict: ctx.verdict,
    health: ctx.health,
    counts: { total: ctx.report.total, passed: ctx.report.passed, failed: ctx.report.failed, flaky: ctx.report.flaky, skipped: ctx.report.skipped },
    dedupKey: computeNotificationDedupKey(input, ctx.report),
    subject: tpl.subject(ctx),
    unexpectedErrors: ctx.miscErrors?.unexpectedErrors,
    perFailure: [...r.details, ...r.flaky].map((d) => `${d.test.title}|${d.category}|${d.regressionStatus}`),
    clusters: r.clusters.map((c) => `${c.signalType}|${c.category}|${c.tests.length}`),
  };
}

const snapshotEq = (a: Run, b: Run): boolean => JSON.stringify(computedSnapshot(a)) === JSON.stringify(computedSnapshot(b));

function main(): void {
  const wantTable = process.argv.includes('--table');
  const wantHtml = process.argv.includes('--html');
  const tpl = new EmailTemplate();
  checkRegistry();

  // 1. replay of 38690038228
  const run = build(replay());
  const c = run.summary.counts;
  check(run.report.failed === 55 && run.report.flaky === 20, 'replay has 55 failed / 20 flaky', `${run.report.failed}/${run.report.flaky}`);
  check(c['environment-suspected'] === 42, 'replay: 42 failed tests environment-suspected (lookup 20 + find-in-list 12 + call-log 10)', String(c['environment-suspected']));
  check(c.flaky === 20, 'replay: 20 flaky stay flaky', String(c.flaky));
  check(c.unclassified === 13, 'replay: 13 unclassified (11 meeting 01503001 + 2 call-log 403)', String(c.unclassified));
  check(c['application-bug-suspected'] === 0 && c['test-or-code-suspected'] === 0, 'replay: no application or test/code labels');
  check(run.summary.dominant?.signatureId === 'search-lookup-miss' && run.summary.dominant.count === 62 && run.summary.dominant.total === 75,
    'replay: banner signature is search-lookup-miss, 62 of 75', JSON.stringify(run.summary.dominant));
  check(run.summary.dominant?.confirmed === true && !!run.summary.dominant?.askKylasTeam, 'replay: banner carries the confirmed ask-the-Kylas-team text');
  const meeting = labelOf(run, 'meeting from contact 0');
  check(meeting.label === 'unclassified' && meeting.evidence.some((e) => /01503001.*ambiguous/.test(e)), 'replay: a 01503001-only failure is unclassified with the ambiguity noted', JSON.stringify(meeting));

  // 2. computed fields identical with and without causes; html differs only by the new fragments
  const without = run.ctxFor(false);
  const subjectBefore = tpl.subject(without);
  const htmlBefore = tpl.htmlReadable(without);
  const regBefore = [...run.details, ...run.flaky].map((d) => `${d.test.title}|${d.category}|${d.regressionStatus}`);
  const snapshot = (ctx: EmailContext): string => {
    const input: NotificationInput = { jsonReportPath: 'x', env: 'staging', branch: 'sandbox', buildNumber: '1', buildUrl: 'u', gitCommit: 'abc1234', triggeredBy: 't', runSource: 'github-actions' };
    return JSON.stringify({
      verdict: ctx.verdict, health: ctx.health, counts: [ctx.report.total, ctx.report.passed, ctx.report.failed, ctx.report.flaky, ctx.report.skipped],
      dedup: computeNotificationDedupKey(input, ctx.report), subject: tpl.subject(ctx), unexpected: ctx.miscErrors?.unexpectedErrors,
    });
  };
  const snapBefore = snapshot(without);
  const withC = run.ctxFor(true);
  const htmlAfter = tpl.htmlReadable(withC);
  check(snapshot(withC) === snapBefore, 'verdict, health, counts, dedup key, subject, unexpectedErrors identical with and without labels');
  check(tpl.subject(withC) === subjectBefore, 'subject line identical');
  check(JSON.stringify([...run.details, ...run.flaky].map((d) => `${d.test.title}|${d.category}|${d.regressionStatus}`)) === JSON.stringify(regBefore), 'category and regression status per failure identical');
  check(normHtml(htmlAfter) === normHtml(htmlBefore), 'email HTML differs only by the banner, summary line, badges and evidence lines');
  check(
    htmlAfter.includes('Likely environment problem: 62 of 75 failed or flaky tests share the signature “search lookup returned no match for a record” (42 failed outright, 20 passed on retry) — see KI-43'),
    'banner text names N of M, the failed/passed-on-retry split and KI-43'
  );
  // build #242: when nothing failed in the end, the environment-problem line is a quiet note BELOW the verdict and the summary, never a headline above them
  {
    const green = tpl.htmlReadable({ ...withC, report: { ...withC.report, failed: 0, failedTests: [] }, verdict: undefined });
    const at = green.indexOf('id="section-suspected-environment"');
    check(at > green.indexOf('Executive Summary') && />Note:<\/strong> Likely environment problem/.test(green) && !green.includes('background:#EEF1FF;padding:12px 28px'), 'green run: "Likely environment problem" is a quiet note below the Executive Summary, not a banner above it');
    check(htmlAfter.indexOf('id="section-suspected-environment"') < htmlAfter.indexOf('Executive Summary') && !/>Note:<\/strong> Likely environment problem/.test(htmlAfter), 'run with failures: the cause banner stays directly under the verdict');
  }
  // item 22 (commit 3): "see KI-43" is a link to its entry, naming the topic file, once the doc locations and the blob base are known
  const linked = tpl.htmlReadable({ ...withC, knownIssuesUrl: 'https://github.com/o/r/blob/abc1234', kiLocations: locateKnownIssues(path.resolve(__dirname, '..')) });
  check(/see <a href="https:\/\/github\.com\/o\/r\/blob\/abc1234\/docs\/known-issues\/watch-items\.md#L\d+"[^>]*>KI-43<\/a> \(watch-items\.md\)/.test(linked), 'item 22: the cause banner links KI-43 to its entry in watch-items.md');
  check(
    htmlAfter.includes('Suspected cause of the 75 tests that did not pass first time (hints, not verdicts): of the 55 still failing, 42 environment, 0 application, 0 test/code, 13 unclassified; 20 passed on a retry.'),
    'summary line: tests that did not pass first time, the still-failing ones split by cause, then how the others passed'
  );
  check(htmlAfter.includes('Of the 75: 55 failed outright, 20 passed on retry.'), 'banner explains what the 75 are');
  const dom = run.summary.dominant!;
  check(dom.count === dom.failedCount + dom.retryCount && dom.total === dom.failedTotal + dom.retryTotal, 'banner arithmetic: count = failed + retry, total = failed + retry (computed)');
  check(dom.failedTotal === run.report.failed && dom.retryTotal === run.report.flaky && run.summary.failedTotal === run.report.failed, 'banner and summary totals equal the report failed and flaky counts');
  check(c['environment-suspected'] + c['application-bug-suspected'] + c['test-or-code-suspected'] + c.unclassified === run.summary.failedTotal, 'summary line: the four causes add up to the failed-outright total');
  check(dom.failedCount === c['environment-suspected'], 'banner failed-outright count equals the summary line environment count in this replay');

  // 3. negative and boundary cases
  const one = build([{ file: 'tests/rbac/deals.rbac.spec.ts', title: 'lone lookup', status: 'failed', error: LOOKUP_ERR('X') }]);
  check(labelOf(one, 'lone lookup').label === 'unclassified' && labelOf(one, 'lone lookup').evidence.some((e) => /only 1 test/.test(e)), 'a single failing lookup test is unclassified', JSON.stringify(labelOf(one, 'lone lookup')));
  check(one.summary.dominant === undefined, 'no banner for a single failure');

  const mk = (n: number, mods: string[]): Spec[] =>
    Array.from({ length: n }, (_, i) => ({ file: `tests/rbac/${mods[i % mods.length]}.rbac.spec.ts`, title: `lk ${i}`, status: 'failed' as const, error: LOOKUP_ERR(`R${i}`) }));
  check(build(mk(7, ['deals', 'leads'])).summary.counts['environment-suspected'] === 0, '7 lookup misses in 2 modules (below N=8): none labelled');
  check(build(mk(8, ['deals', 'leads'])).summary.counts['environment-suspected'] === 8, '8 lookup misses in 2 modules: all environment-suspected');
  check(build(mk(12, ['deals'])).summary.counts['environment-suspected'] === 0, '12 lookup misses in ONE module: none labelled (needs 2 modules)');

  const loc = build([{ file: 'tests/ui/deals/deals.spec.ts', title: 'locator only', status: 'failed', error: "Error: strict mode violation: getByRole('button') resolved to 2 elements" }]);
  check(labelOf(loc, 'locator only').label === 'test-or-code-suspected', 'locator failure, no network error, no signature: test-or-code-suspected');
  const locNet = build([{ file: 'tests/ui/deals/deals.spec.ts', title: 'locator plus 422', status: 'failed', error: "Error: strict mode violation: getByRole('button') resolved to 2 elements", misc: [{ statusCode: 422, apiErrorCode: '01503001', url: 'https://api.example.invalid/v1/meetings' }] }]);
  check(labelOf(locNet, 'locator plus 422').label === 'unclassified', 'locator failure WITH a captured HTTP error: unclassified');
  const plain = build([{ file: 'tests/ui/deals/deals.spec.ts', title: 'odd timeout', status: 'failed', error: 'TimeoutError: page.goto: Timeout 30000ms exceeded.' }]);
  check(labelOf(plain, 'odd timeout').label === 'unclassified', 'a plain timeout with no signature: unclassified');

  // Plan-limit modal (2026-11-26, BasePage.overlayError): the failure text names the modal, so the email says "plan limit".
  const PLAN_ERR = (what: string): string =>
    `Error: ${what}: Kylas showed 'Upgrade your plan' (account plan limit reached) instead of the expected UI — the account hit a plan limit (records, custom fields, …); nothing in the test can fix that. Original: locator.waitFor: Timeout 60000ms exceeded.`;
  const planMods = ['deals', 'leads', 'contacts', 'companies', 'tasks'];
  const planSpecs: Spec[] = Array.from({ length: 12 }, (_, i) => ({ file: `tests/ui/${planMods[i % planMods.length]}/x${i}.spec.ts`, title: `plan limit ${i}`, status: 'failed' as const, error: PLAN_ERR(`Add ${planMods[i % planMods.length]} form ${i}`) }));
  const planRun = build(planSpecs);
  check(planSpecs.every((sp) => labelOf(planRun, sp.title).signatureId === 'account-plan-limit' && labelOf(planRun, sp.title).label === 'environment-suspected'), 'plan-limit modal in the error: every test labelled account-plan-limit, environment-suspected');
  check(planRun.summary.dominant?.signatureId === 'account-plan-limit' && planRun.summary.dominant.count === 12, 'plan-limit modal: the banner signature is account-plan-limit, 12 of 12', JSON.stringify(planRun.summary.dominant));
  const planHtml = tpl.htmlReadable(planRun.ctxFor(true));
  check(planHtml.includes('Likely environment problem: 12 of 12 failed or flaky tests share the signature “Kylas plan limit reached'), 'plan-limit modal: the email headline says the plan limit was reached, not a list of locator failures');
  const oneModal = build([planSpecs[0]]);
  check(labelOf(oneModal, 'plan limit 0').signatureId === 'account-plan-limit', 'a single test showing the plan-limit modal is already labelled (the text is explicit)');
  // red samples: the same shape of failure WITHOUT the plan-limit modal must not be labelled
  const missing = build([{ file: 'tests/ui/deals/deals.spec.ts', title: 'plain missing element', status: 'failed', error: 'Error: Add deal form: not rendered within 60 s. Original: locator.waitFor: Timeout 60000ms exceeded.' }]);
  check(labelOf(missing, 'plain missing element').signatureId !== 'account-plan-limit', 'red sample: a normal missing element is NOT labelled account-plan-limit', JSON.stringify(labelOf(missing, 'plain missing element')));
  const otherModal = build([{ file: 'tests/ui/deals/deals.spec.ts', title: 'other modal open', status: 'failed', error: "Error: Add deal form: a modal or overlay is open over the page ('Confirm delete') instead of the expected UI, so the element is covered or was never rendered. Original: locator.waitFor: Timeout 60000ms exceeded." }]);
  check(labelOf(otherModal, 'other modal open').signatureId !== 'account-plan-limit', 'red sample: a different modal named in the error is NOT labelled account-plan-limit', JSON.stringify(labelOf(otherModal, 'other modal open')));

  const rep500 = (code: string): Spec => ({ file: 'tests/ui/reports/reports.spec.ts', title: `report ${code}`, status: 'failed', error: 'Error: report not saved', misc: [{ statusCode: 500, apiErrorCode: code, url: 'https://api.example.invalid/v3/reports' }] });
  check(labelOf(build([rep500('01403004')]), 'report 01403004').label === 'application-bug-suspected', 'HTTP 500 01403004 on POST /v3/reports: application-bug-suspected');
  check(labelOf(build([rep500('09999999')]), 'report 09999999').label === 'unclassified', 'HTTP 500 with an unknown code: unclassified');

  // PUT /products/{id} 500 00903002 (main run 39534804354): breadth 2 tests / 1 module, exact method + path + code.
  const prod500 = (n: number, over: Partial<MiscError> = {}): Spec[] =>
    Array.from({ length: n }, (_, i) => ({ file: 'tests/rbac/productsAndServices.rbac.spec.ts', title: `product edit ${i}`, status: 'failed' as const, error: 'Error: Backend rejected the save: PUT /v1/products/{id} -> 500 00903002', misc: [{ statusCode: 500, apiErrorCode: '00903002', method: 'PUT', url: `https://api.example.invalid/v1/products/51213${i}`, ...over }] }));
  check(labelOf(build(prod500(2)), 'product edit 0').signatureId === 'products-put-500-00903002', 'PUT /products/{id} 500 00903002 in 2 tests: labelled products-put-500-00903002');
  check(labelOf(build(prod500(2)), 'product edit 0').label === 'application-bug-suspected', 'PUT /products/{id} 500 00903002: application-bug-suspected');
  check(labelOf(build(prod500(1)), 'product edit 0').label === 'unclassified', 'one test with PUT /products/{id} 500 00903002: unclassified (needs 2)');
  check(labelOf(build(prod500(2, { apiErrorCode: '00903003' })), 'product edit 0').label === 'unclassified', 'PUT /products/{id} 500 with another code: unclassified');
  check(labelOf(build(prod500(2, { method: 'POST', url: 'https://api.example.invalid/v1/products/' })), 'product edit 0').label === 'unclassified', 'POST /products/ 500 00903002 (wrong method and path): unclassified');
  check(labelOf(build(prod500(2, { statusCode: 403 })), 'product edit 0').label === 'unclassified', 'PUT /products/{id} 403 00903002 (RBAC denial): unclassified');

  // POST /contacts/ 400 000000 with empty errorDetails (main run 39470566009): 000000 is generic, so body shape + breadth 5 tests / 2 modules.
  const contact400 = (n: number, over: Partial<MiscError> = {}, modules: string[] = ['contacts', 'companies']): Spec[] =>
    Array.from({ length: n }, (_, i) => ({ file: `tests/ui/${modules[i % modules.length]}/x.spec.ts`, title: `contact create ${i}`, status: 'failed' as const, error: 'Error: Backend rejected the save: POST /v1/contacts/ -> 400 000000', misc: [{ statusCode: 400, apiErrorCode: '000000', method: 'POST', url: 'https://api.example.invalid/v1/contacts/', responseBody: '{"code":"000000","message":"Something did not work as expected","errorDetails":null}', ...over }] }));
  check(labelOf(build(contact400(5)), 'contact create 0').signatureId === 'contacts-post-400-000000-empty', 'POST /contacts/ 400 000000, empty errorDetails, 5 tests in 2 modules: labelled');
  check(labelOf(build(contact400(4)), 'contact create 0').label === 'unclassified', 'POST /contacts/ 400 000000 in 4 tests: unclassified (needs 5)');
  check(labelOf(build(contact400(6, {}, ['contacts'])), 'contact create 0').label === 'unclassified', 'POST /contacts/ 400 000000 in ONE module: unclassified (needs 2)');
  check(labelOf(build(contact400(5, { responseBody: '{"code":"000000","errorDetails":[{"field":"email"}]}' })), 'contact create 0').label === 'unclassified', 'POST /contacts/ 400 000000 WITH errorDetails (a real validation error): unclassified');
  check(labelOf(build(contact400(5, { url: 'https://api.example.invalid/v1/leads/' })), 'contact create 0').label === 'unclassified', 'POST /leads/ 400 000000 (other module): unclassified');
  check(labelOf(build(contact400(5, { apiErrorCode: '029003' })), 'contact create 0').label === 'unclassified', 'POST /contacts/ 400 with another code: unclassified');

  const gw = (n: number): Spec[] => Array.from({ length: n }, (_, i) => ({ file: `tests/ui/${['deals', 'leads', 'tasks'][i % 3]}/x.spec.ts`, title: `gw ${i}`, status: 'failed' as const, error: 'Error: Request failed', misc: [{ statusCode: 502, url: 'https://api.example.invalid/v1/leads' }] }));
  check(build(gw(4)).summary.counts['environment-suspected'] === 4, '502s across modules: environment-suspected');
  check(build(gw(1)).summary.counts['environment-suspected'] === 0, 'one stray 502: unclassified');
  check(labelOf(build([{ file: 'tests/ui/deals/x.spec.ts', title: 'refused', status: 'failed', error: 'Error: connect ECONNREFUSED 127.0.0.1:443' }]), 'refused').label === 'environment-suspected', 'ECONNREFUSED alone: environment-suspected');

  const js = (n: number, ki?: KnownIssueMatch): Spec[] => Array.from({ length: n }, (_, i) => ({ file: 'tests/ui/meetings/m.spec.ts', title: `js ${i}`, status: 'failed' as const, error: "TypeError: Cannot read properties of undefined (reading 'x')", knownIssue: ki }));
  check(build(js(1)).summary.counts['application-bug-suspected'] === 0, 'one JS crash, no known-issue match: unclassified');
  check(build(js(1, { file: 'docs/known-issues/locators-and-timing.md', line: 1, matchedPhrase: 'x', kind: 'quoted-substring' })).summary.counts['application-bug-suspected'] === 1, 'one JS crash WITH a known-issue match: application-bug-suspected');
  check(build(js(2)).summary.counts['application-bug-suspected'] === 2, 'the same JS crash in 2 tests: application-bug-suspected');

  const dominatedWithLocator = build([
    ...mk(10, ['deals', 'leads']),
    { file: 'tests/ui/deals/deals.spec.ts', title: 'locator in a bad run', status: 'failed', error: "Error: strict mode violation: getByRole('button') resolved to 2 elements" },
  ]);
  check(labelOf(dominatedWithLocator, 'locator in a bad run').label === 'unclassified' && labelOf(dominatedWithLocator, 'locator in a bad run').evidence[0].startsWith('not labelled test/code'),
    'in a run dominated by an environment signature a locator miss is NOT labelled test/code');

  // 4. expectedReason must never change a label
  const base = build(replay());
  for (const reason of ['rbac', 'background-noise', undefined] as const) {
    const r = build(replay(), registry, reason);
    const same = JSON.stringify([...base.assessed.values()].map((a) => a.label)) === JSON.stringify([...r.assessed.values()].map((a) => a.label));
    check(same, `expectedReason=${String(reason)} on every misc error changes no label`);
  }

  // 5. flaky is always flaky; a bad registry fails loudly; empty registry leaves everything unclassified
  check(c.flaky === 20 && [...run.assessed.values()].filter((a) => a.label === 'flaky' && a.signatureId === 'search-lookup-miss').length === 20, 'flaky tests keep the flaky label and still count toward the signature');
  const throws = (reg: unknown): boolean => {
    try { parseSignatureRegistry(reg); return false; } catch { return true; }
  };
  const good = registry.signatures[0];
  check(throws({ version: 1, ambiguousCodes: [], signatures: [{ ...good, errorPatterns: ['('] }] }), 'a registry entry with an invalid pattern is rejected');
  check(throws({ version: 1, ambiguousCodes: [], signatures: [{ ...good, label: 'flaky' }] }), 'a registry entry cannot carry the flaky/test-or-code label');
  check(throws({ version: 1, ambiguousCodes: [], signatures: [{ ...good, minTests: 0 }] }), 'a registry entry needs minTests >= 1');
  check(throws({ version: 1, ambiguousCodes: [], signatures: [good, good] }), 'duplicate registry ids are rejected');
  const emptyRun = build(replay(), { version: 1, ambiguousCodes: [], signatures: [] });
  check(emptyRun.summary.counts.unclassified + emptyRun.summary.counts['test-or-code-suspected'] === 55 && emptyRun.summary.dominant === undefined, 'empty registry: no environment/application label and no banner');

  // 7. evidence wording, banner arithmetic, ask-the-Kylas-team text, loader (2026-10-16 polish)
  const RAW = /locator\(|hasText|retryFind|\.first\(\)|\.filter\(|\bat \.\.\/|\bat \/|^\s*>?\s*\d+ \|\s|Rec \d|Phone \d|Timeout \d+ms/;
  const allEvidence = (r: Run): string[] => [...r.assessed.values()].flatMap((a) => a.evidence);
  check(allEvidence(run).every((e) => !RAW.test(e)), 'evidence lines never quote code, locators, stack text or record names (replay)', allEvidence(run).filter((e) => RAW.test(e))[0] ?? '');
  const lk = labelOf(run, 'lookup after create 0');
  check(
    lk.evidence[0] === 'search-lookup-miss — search lookup returned no match for a record: the error text shows a dropdown option that never became visible after a search; 62 tests across 8 modules share it (42 failed outright, 20 passed on retry); see KI-43',
    'evidence line for a failed lookup test: id, description, matched part in words, breadth with the failed/retry split',
    lk.evidence[0]
  );
  const lkFlaky = labelOf(run, 'lookup after create 24');
  check(lkFlaky.label === 'flaky' && lkFlaky.evidence.some((e) => e.startsWith('failing attempt matched search-lookup-miss — ') && e.includes('62 tests across 8 modules share it (42 failed outright, 20 passed on retry)')), 'flaky test evidence uses the same wording', JSON.stringify(lkFlaky.evidence));

  // every errorPattern of the lookup signature, and the other entries, produce their own plain-language note
  const noteCases: Array<[string, string, string, string?]> = [
    ['search-lookup-miss', 'a dropdown option that never became visible after a search', LOOKUP_ERR('Zed Name')],
    ['search-lookup-miss', 'a dropdown that showed no options after a search', 'Error: No Contact options found in dropdown'],
    ['search-lookup-miss', 'a live search that returned no options', 'Error: live search for the company returned no options after 3 attempt(s)'],
    ['search-lookup-miss', 'dropdown options that did not appear after a search', 'Error: options did not appear after 3 attempt(s)'],
    ['search-lookup-miss', 'a list search that found nothing after a create', 'Error: expect(received).toBeTruthy()\n\nReceived: false', FIND_SNIPPET],
  ];
  const reg0 = registry.signatures.find((x) => x.id === 'search-lookup-miss')!;
  check(noteCases.length === reg0.errorPatterns!.length, 'one note test per search-lookup-miss pattern');
  for (const [id, note, err, snippet] of noteCases) {
    const r = build(Array.from({ length: 8 }, (_, i) => ({ file: `tests/rbac/${['deals', 'leads'][i % 2]}.rbac.spec.ts`, title: `note ${i}`, status: 'failed' as const, error: err, snippet })));
    const a = labelOf(r, 'note 0');
    check(a.signatureId === id && a.evidence[0].includes(`the error text shows ${note}`) && !RAW.test(a.evidence[0]), `evidence names the matched part in words: ${note}`, a.evidence[0]);
  }
  const jsEv = labelOf(build(js(2)), 'js 0').evidence[0];
  check(jsEv.startsWith('client-js-crash — client-side JavaScript crash: the error text shows a JavaScript read of a property of undefined or null;') && !RAW.test(jsEv), 'client-js-crash evidence uses its note, not the stack text', jsEv);
  const gwEv = labelOf(build(gw(4)), 'gw 0').evidence[0];
  check(/^gateway-5xx — HTTP 502\/503\/504 from the API: a captured response of HTTP 502 on POST \/v1\/leads; 4 tests across 3 modules share it \(4 failed outright\); see KI-43$/.test(gwEv), 'gateway-5xx evidence names the captured status and path only', gwEv);
  const refEv = labelOf(build([{ file: 'tests/ui/deals/x.spec.ts', title: 'refused', status: 'failed', error: 'Error: connect ECONNREFUSED 127.0.0.1:443' }]), 'refused').evidence[0];
  check(refEv.startsWith('connection-refused — connection refused (ECONNREFUSED): the error text shows a refused TCP connection') && !refEv.includes('127.0.0.1'), 'connection-refused evidence does not echo the address', refEv);
  const repEv = labelOf(build([rep500('01403004')]), 'report 01403004').evidence[0];
  check(repEv.startsWith('reports-500-01403004 — HTTP 500 01403004 on POST /v3/reports: a captured response of HTTP 500 01403004 on POST /v3/reports; 1 test across 1 module shares it (1 failed outright)'), 'misc-based evidence reads in words', repEv);

  // banner arithmetic: failed outright vs passed on retry, always computed
  const lookups = (failed: number, retry: number): Spec[] =>
    Array.from({ length: failed + retry }, (_, i) => ({ file: `tests/rbac/${['deals', 'leads', 'tasks'][i % 3]}.rbac.spec.ts`, title: `lk ${i}`, status: (i < failed ? 'failed' : 'flaky') as 'failed' | 'flaky', error: LOOKUP_ERR(`R${i}`) }));
  const other = (n: number): Spec[] => Array.from({ length: n }, (_, i) => ({ file: 'tests/ui/tasks/t.spec.ts', title: `other ${i}`, status: 'failed' as const, error: 'Error: widget not saved' }));
  for (const [f, r, o] of [[9, 3, 4], [9, 0, 0], [0, 9, 0], [20, 11, 5]] as const) {
    const b = build([...lookups(f, r), ...other(o)]);
    const d = b.summary.dominant;
    const html = tpl.htmlReadable(b.ctxFor(true));
    const total = f + r + o + 0;
    const expectSplit = [f > 0 ? `${f} failed outright` : '', r > 0 ? `${r} passed on retry` : ''].filter(Boolean).join(', ');
    check(!!d && d.count === f + r && d.failedCount === f && d.retryCount === r && d.total === total && d.failedTotal === f + o && d.retryTotal === r, `banner arithmetic ${f} failed + ${r} retry (+${o} other): computed split`, JSON.stringify(d));
    check(html.includes(`${f + r} of ${total} failed or flaky tests share the signature “search lookup returned no match for a record” (${expectSplit}) — see KI-43`), `banner wording for ${f} failed + ${r} passed on retry`);
    const wantSummary = f + o > 0
      ? `of the ${f + o} still failing, ${f} environment, 0 application, 0 test/code, ${o} unclassified${r > 0 ? `; ${r} passed on a retry` : ''}.`
      : `none is still failing; ${r} passed on a retry.`;
    const wantHeading = `${f + o + r} test${f + o + r === 1 ? '' : 's'} that did not pass first time`;
    check(html.includes(`Suspected cause of the ${wantHeading} (hints, not verdicts): ${wantSummary}`), `summary line for ${f} failed + ${r} passed on retry (+${o} other)`);
  }

  // ask-the-Kylas-team: dated, labelled, only for confirmed signatures
  const bannerHtml = tpl.htmlReadable(run.ctxFor(true));
  const ask = reg0.askKylasTeam!;
  check(bannerHtml.includes('Observed on 2026-10-15 (a one-off manual check, not measured by this run): ') && bannerHtml.includes(ask.observation.slice(0, 40)), 'banner shows the probe as a dated, one-off observation');
  check(bannerHtml.includes('Signature registered 2026-10-15.'), 'banner shows the date the signature was registered');
  check(bannerHtml.includes(ask.question.slice(0, 40)) && !/\(probe 2026-10-15\)/.test(bannerHtml), 'question and observation are shown separately');
  const unconfirmed: SignatureRegistry = { ...registry, signatures: registry.signatures.map((x) => (x.id === 'search-lookup-miss' ? { ...x, confirmed: false } : x)) };
  const unconfirmedHtml = tpl.htmlReadable(build(replay(), unconfirmed).ctxFor(true));
  check(unconfirmedHtml.includes('Likely environment problem') && !unconfirmedHtml.includes('To ask the Kylas dev team') && !unconfirmedHtml.includes('Observed on'), 'an unconfirmed signature still gets the banner but no ask-the-Kylas-team text or probe date');

  // registry validation and the loader with bad files
  const withEntry = (patch: Record<string, unknown>): unknown => ({ version: 1, ambiguousCodes: [], signatures: [{ ...reg0, ...patch }] });
  check(throws(withEntry({ errorPatternNotes: undefined })), 'a pattern entry without notes is rejected');
  check(throws(withEntry({ errorPatternNotes: ['only one'] })), 'a notes array of the wrong length is rejected');
  check(throws(withEntry({ errorPatternNotes: reg0.errorPatterns!.map(() => ' ') })), 'an empty note is rejected');
  check(throws(withEntry({ askKylasTeam: 'a plain string' })), 'the old string-form askKylasTeam is rejected');
  check(throws(withEntry({ askKylasTeam: { ...ask, observed: 'yesterday' } })), 'askKylasTeam without an ISO observed date is rejected');
  check(throws(withEntry({ askKylasTeam: { ...ask, observation: '' } })), 'askKylasTeam without an observation is rejected');
  check(throws(withEntry({ askKylasTeam: undefined })), 'a confirmed environment signature without askKylasTeam is rejected');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-registry-'));
  const badFiles: Array<[string, string | null]> = [
    ['not json', '{ this is not json'],
    ['wrong shape', JSON.stringify({ version: 1, signatures: 'nope' })],
    ['bad pattern', JSON.stringify(withEntry({ errorPatterns: ['('] }))],
    ['missing file', null],
  ];
  for (const [name, body] of badFiles) {
    const f = path.join(tmp, `${name.replace(/ /g, '-')}.json`);
    if (body !== null) fs.writeFileSync(f, body);
    const res = loadSignatureRegistry(f);
    check(res.registry === EMPTY_REGISTRY && !!res.error, `loader with a ${name} file: empty registry plus an error message, no throw`, JSON.stringify(res.error));
    check(((): boolean => { try { readSignatureRegistryStrict(f); return false; } catch { return true; } })(), `strict reader throws on a ${name} file`);
  }
  const goodFile = path.join(tmp, 'good.json');
  fs.writeFileSync(goodFile, JSON.stringify(registry));
  check(loadSignatureRegistry(goodFile).error === undefined && loadSignatureRegistry(goodFile).registry.signatures.length === registry.signatures.length, 'loader with a valid copy of the registry: no error');
  fs.rmSync(tmp, { recursive: true, force: true });
  const degraded = build(replay(), EMPTY_REGISTRY);
  check(degraded.summary.dominant === undefined && snapshotEq(degraded, run), 'with an unusable registry the email loses only labels: verdict, health, counts, subject, dedup key identical');

  // 8. the unclassified groups of sandbox 38747943631 stay unclassified: no registry entry has evidence for them
  const realUnclassified: Spec[] = [
    ...Array.from({ length: 3 }, (_, i) => ({
      file: 'tests/rbac/call-logs.rbac.spec.ts', title: `call log 403 ${i}`, status: 'failed' as const,
      error: "Error: Validation errors found in call log create form:\n  Error messages: ErrorUhoh! You don't seem to have the necessary permission to perform this activity.",
      misc: [{ statusCode: 403, apiErrorCode: '02001006', apiErrorMessage: 'Call log on this entity is not allowed.', url: 'https://api.example.invalid/call-logs/' }],
    })),
    ...['companies', 'contacts', 'deals', 'leads'].map((m, i) => ({
      file: `tests/ui/${m}/${m}.spec.ts`, title: `deal added, not shown ${i}`, status: 'failed' as const,
      error: "Error: expect(locator).toBeVisible() failed\n\n    Locator: locator('a.list__anchor.row').filter({ hasText: 'Deal-X' }).first()\n    Expected: visible\n    Error: element(s) not found\n\n    Call log:\n      - waiting for locator('a.list__anchor.row')",
    })),
    ...Array.from({ length: 2 }, (_, i) => ({ file: 'tests/ui/leads/leads.spec.ts', title: `converted badge ${i}`, status: 'failed' as const, error: "TimeoutError: locator.waitFor: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator('text=Lead Converted').first() to be visible" })),
    ...Array.from({ length: 2 }, (_, i) => ({ file: `tests/${i ? 'rbac' : 'ui'}/reports/reports.spec.ts`, title: `drill-through ${i}`, status: 'failed' as const, error: 'Error: verifyRunCountForEntity(Quotation): drill-through undercounts after 3 attempt(s)' })),
    ...Array.from({ length: 11 }, (_, i) => ({
      file: `tests/${i % 2 ? 'rbac' : 'ui'}/${['meetings', 'contacts', 'companies'][i % 3]}.spec.ts`, title: `meeting 422 ${i}`, status: 'failed' as const, error: MEETING_ERR('lead'), misc: m422('lead'),
    })),
  ];
  const ru = build(realUnclassified);
  check([...ru.assessed.values()].every((a) => a.label === 'unclassified') && ru.summary.dominant === undefined, 'real unclassified shapes (403 call-logs, deal not shown, Lead Converted, drill-through, 01503001): all stay unclassified');


  // 9. rerun shard (ADR 0015): one email, first run next to after-rerun; without a summary the email is exactly as before
  const rr = run.ctxFor(true);
  const baseHtml = tpl.htmlReadable(rr);
  // the first test of the first cluster: the one whose full card the email shows (a cluster's other tests are one line each, 'same cause')
  const failedT = rr.clusters?.[0]?.details[0]?.test ?? run.report.failedTests[0];
  const flakyT = run.report.flakyTests[0];
  const rerunSummary: RerunSummary = {
    version: 1, ran: true, maxTests: 60, retries: 0, includeFlaky: true, candidates: 3, recovered: 1, stillFailing: 1,
    firstRun: { passed: 100, failed: 4, flaky: 2 }, afterRerun: { passed: 101, failed: 3, flaky: 2 },
    excluded: [{ file: 'ui/formFields/leadFieldLimits.spec.ts', title: 'ff', reason: 'shared-config suite' }],
    rows: [
      { key: 'k1', file: failedT.file, line: 1, title: failedT.title, first: 'failed', rerun: 'failed', final: 'failed', reason: 'timedOut' },
      { key: 'k2', file: flakyT.file, line: 2, title: flakyT.title, first: 'failed', rerun: 'passed', final: 'passed' },
    ],
  };
  const withRerun = { ...rr, rerun: rerunSummary };
  const rerunHtml = tpl.htmlReadable(withRerun);
  check(normHtml(tpl.htmlReadable({ ...rr, rerun: null })) === normHtml(baseHtml) && normHtml(tpl.htmlReadable({ ...rr, rerun: undefined })) === normHtml(baseHtml), 'rerun: no summary (kill switch off, old run) = the email is exactly as before');
  check(snapshot(withRerun) === snapshot(rr) && tpl.subject(withRerun) === tpl.subject(rr), 'rerun: verdict, health, counts, dedup key and subject do not change with the rerun section');
  check(/First run<\/th>/.test(rerunHtml) && /Final result<\/th>/.test(rerunHtml) && !/After rerun<\/th>/.test(rerunHtml), 'rerun: summary table has the columns "First run" and "Final result"');
  check(rerunHtml.includes('1 after the rerun') && rerunHtml.includes('Passed on rerun') && !rerunHtml.includes('recovered on rerun'), 'rerun: a test that passed on the rerun is counted as Passed ("1 after the rerun") and named "Passed on rerun"');
  const cardsHtml = tpl.renderHtml(withRerun, 10);
  check(cardsHtml.includes('first run <strong>Failed</strong> &rarr; rerun <strong>Failed</strong> &rarr; final <strong style="color:#CF222E;">Failed</strong>'), 'rerun: the failed test card shows first run -> rerun -> final (cards forced: html() drops cards when the email is too big for Gmail)');
  check((cardsHtml.match(/final <strong/g) ?? []).length >= 2, 'rerun: the flaky row and the failed card both show first -> rerun -> final');
  check(/(?:was|were) not rerun/.test(rerunHtml) && rerunHtml.includes('section-rerun'), 'rerun: excluded tests are mentioned, the section has an anchor');
  const capHtml = tpl.htmlReadable({ ...rr, rerun: { ...rerunSummary, ran: false, reason: 'cap', candidates: 90, rows: [] } });
  check(capHtml.includes('Not rerun: 90 failed/flaky tests are more than the limit of 60'), 'rerun: a skipped rerun (cap) says why');
  check(!tpl.htmlReadable({ ...rr, rerun: { ...rerunSummary, ran: false, reason: 'none', rows: [], excluded: [] } }).includes('section-rerun'), 'rerun: nothing to rerun = no rerun section');
  check(tpl.htmlReadable({ ...rr, rerun: { ...rerunSummary, rerunOf: { runId: '99', runNumber: '12' } } }).includes('Manual rerun of run #12'), 'rerun: a manual rerun names the run it reran');

  // 10. email review 2026-11-03: fixes proven by evidence
  check(!baseHtml.includes('id=""'), 'email: no empty id="" attribute on flaky rows without detail');
  const mkReport = (results: Array<{ file: string; title: string; status: string; expected?: string; ann?: boolean; res: string[] }>): ParsedReport => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
    const f = path.join(d, 'results.json');
    fs.writeFileSync(f, JSON.stringify({
      config: { version: '1.60.0', workers: 1, projects: [{ name: 'chromium' }] },
      stats: { duration: 1000, startTime: '2026-11-03T06:00:00.000Z' },
      suites: results.map((r) => ({ file: r.file, specs: [{ title: r.title, file: r.file, line: 1, tests: [{ projectName: 'chromium', status: r.status, expectedStatus: r.expected ?? 'passed', annotations: r.ann ? [{ type: 'skip' }] : [], results: r.res.map((st) => { const [status, tag] = st.split(':'); return { status, duration: 10, error: status === 'failed' ? { message: 'x' } : undefined, ...(tag === 'rerun' ? { rerun: true } : {}) }; }) }] }] })),
    }));
    const rep = new ReportParser().parse(f);
    fs.rmSync(d, { recursive: true, force: true });
    return rep;
  };
  const sweep = mkReport([
    { file: 'ui/a.spec.ts', title: 'first fails', status: 'unexpected', res: ['failed', 'failed'] },
    { file: 'ui/a.spec.ts', title: 'dependent did not run', status: 'skipped', res: ['skipped', 'skipped'] },
    { file: 'ui/a.spec.ts', title: 'passed in a swept block', status: 'expected', res: ['passed', 'passed'] },
  ]);
  check(sweep.testsNeedingRetry === 1 && sweep.testsSweptByRetry === 1, 'parser: the retry split is also counted in tests (1 needed a retry, 1 swept in by a serial block)', `${sweep.testsNeedingRetry}/${sweep.testsSweptByRetry}`);
  check(sweep.totalRetries === 2 && sweep.retriesFromNonCleanTests === 1 && sweep.retriesFromCleanSweeps === 1, 'parser: a serial dependent that did not run ([skipped, skipped]) adds no retry; the swept count is only tests that really passed twice', `${sweep.totalRetries}/${sweep.retriesFromNonCleanTests}/${sweep.retriesFromCleanSweeps}`);
  check(sweep.skipped === 1 && sweep.total === 3 && sweep.passed + sweep.failed + sweep.flaky + sweep.skipped === sweep.total, 'parser: passed + failed + flaky + skipped = total');
  const twoRetries = mkReport([{ file: 'ui/a.spec.ts', title: 'flaky twice', status: 'flaky', res: ['failed', 'failed', 'passed'] }, { file: 'ui/a.spec.ts', title: 'flaky once', status: 'flaky', res: ['failed', 'passed'] }]);
  const retryHtml = tpl.htmlReadable({ ...rr, report: twoRetries, clusters: [], flakyFailureDetails: [] });
  check(!retryHtml.includes('id=""'), 'email: flaky rows without a detail card carry no id attribute');
  check(retryHtml.includes('2 retries</td>') && retryHtml.includes('1 retry</td>') && !retryHtml.includes('2 retry<'), 'email: "1 retry", "2 retries" (never "2 retry")');


  // 11. two labels that cannot be confused, and retry vs rerun wording (email review follow-up, 2026-11-03)
  // 11a. "Passed first time" never rounds up to 100 while any test did not pass first time (build #227: 952 of 955 = 99.7% read 100%)
  check(passRatePercent(938, 941) === 99.7 && passRatePercent(952, 955) === 99.7 && passRatePercent(954, 955) === 99.9, 'pass rate: 938/941 reads 99.7%, 952/955 99.7%, 954/955 99.9% (nearest decimal)');
  check(passRatePercent(99999, 100000) === 99.9 && passRatePercent(940, 941) === 99.9, 'pass rate: a value that rounds to 100.0 with a test not passed stays 99.9');
  check(passRatePercent(955, 955) === 100 && passRatePercent(0, 0) === 0 && passRatePercent(9999, 10000) === 99.9, 'pass rate: all passed = 100, empty = 0, 9999/10000 = 99.9 (never 100.0)');
  check(baseHtml.includes('>Passed first time<') && !baseHtml.includes('>Pass Rate<'), 'email: the KPI tile is "Passed first time" (passed / all tests), not "Pass Rate"');
  check(baseHtml.includes('Passed incl. flaky:') && !baseHtml.includes('Pass rate:'), 'email: the Health factor is "Passed incl. flaky" (passed + flaky over executed), not a second "Pass rate"');
  const seriesHtml = tpl.htmlReadable({ ...rr, passRateSeries: [{ buildNumber: '6', passRate: 90, timestamp: 't' }, { buildNumber: '7', passRate: 80, timestamp: 't' }] });
  check(seriesHtml.includes('Passed first time — last 2 runs') && !seriesHtml.includes('Pass rate — last'), 'email: the trend series is labelled "Passed first time"');
  const viaRerun = mkReport([
    { file: 'ui/a.spec.ts', title: 'recovered', status: 'expected', res: ['failed', 'failed', 'passed:rerun'] },
    { file: 'ui/a.spec.ts', title: 'retry then rerun', status: 'expected', res: ['failed', 'passed', 'passed:rerun'] },
    { file: 'ui/a.spec.ts', title: 'retry only', status: 'flaky', res: ['failed', 'passed'] },
  ]);
  const viaRerunHtml = tpl.htmlReadable({ ...rr, report: viaRerun, clusters: [], flakyFailureDetails: [] });
  check(viaRerun.totalRetries === 5 && viaRerun.retriesFromRerun === 2, 'parser: 3 flaky tests = 5 retries, 2 of them rerun-shard attempts', `${viaRerun.totalRetries}/${viaRerun.retriesFromRerun}`);
  check(/\d+ tests? needed a retry; the rerun added 2 attempts/.test(viaRerunHtml) || /needed a retry[^<]*; the rerun added 2 attempts/.test(viaRerunHtml), 'email: the Retries tile says in tests how many needed a retry and how many attempts the rerun added, in plain words');
  check(!baseHtml.includes('the rerun added') && !baseHtml.includes('from the rerun,'), 'email: a run without a rerun has no rerun attempts in the Retries tile');
  { const sec = rerunHtml.slice(rerunHtml.indexOf('id="section-rerun"')).replace(/<[^>]*>/g, ' '); check(/2 tests were rerun after the main run|1 test was rerun after the main run|tests were rerun after the main run/.test(sec) && !/rerun shard|in-job retr|Retries tile counts/.test(sec), 'email: the rerun section says what was rerun in plain words, without "rerun shard", "in-job retries" or "the Retries tile counts"'); }
  check(/id="section-rerun"[\s\S]*First run<\/th>/.test(tpl.htmlReadable({ ...rr, rerun: { ...rerunSummary, retries: 2 } })), 'email: the First run / Final result counts stay in the Rerun section');
  const unstableViaRerun = [...viaRerun.flakyTests, ...viaRerun.passedOnRerunTests];
  const flagOf = (t: string): boolean | undefined => unstableViaRerun.find((x) => x.title === t)?.recoveredOnRerun;
  check(flagOf('recovered') === true && flagOf('retry then rerun') === undefined && flagOf('retry only') === undefined, 'parser: only a test that failed every first-run attempt and passed on the rerun is "recoveredOnRerun" (Passed in the counts, listed as passed on rerun)');
  check(splitText(2, 3, 1) === '2 failed outright, 2 passed on retry, 1 passed only on the rerun' && splitText(2, 3) === '2 failed outright, 3 passed on retry' && splitText(0, 1, 1) === '1 passed only on the rerun', 'wording: splitText says "passed on retry" or "passed only on the rerun" by what happened; without a rerun it is unchanged');
  const viaAssessed = assessCauses(unstableViaRerun.map((t) => ({ test: t, related: [] })), registry, { previousRunFailedTitles: null, recurringFailures: [], shardCompleteness: null });
  const viaSummary = summarizeCauses(viaAssessed.values(), registry, null);
  check(viaSummary.retryTotal === 3 && viaSummary.rerunTotal === 1, 'summary: 3 flaky-like tests, 1 of them passed only on the rerun', `${viaSummary.retryTotal}/${viaSummary.rerunTotal}`);
  const recoveredEvidence = viaAssessed.get(unstableViaRerun.find((x) => x.title === 'recovered')!)?.evidence[0] ?? '';
  check(recoveredEvidence.startsWith('passed only on the rerun (failed 2 times first)'), 'card evidence: a test that passed only on the rerun says so, not "passed on retry"', recoveredEvidence);
  check((viaAssessed.get(unstableViaRerun.find((x) => x.title === 'retry only')!)?.evidence[0] ?? '').startsWith('passed on retry (1 retry)'), 'card evidence: an in-job retry still says "passed on retry"');
  const viaHtml = tpl.htmlReadable({ ...rr, report: viaRerun, causeSummary: viaSummary, clusters: [], flakyFailureDetails: [] });
  check(viaHtml.includes('Suspected cause of the 3 tests that did not pass first time (hints, not verdicts): none is still failing; 1 failed every attempt and passed on the rerun, 2 passed on a retry.'), 'email summary line: "1 failed every attempt and passed on the rerun, 2 passed on a retry"');

  // 6. output
  if (wantTable) {
    out('\nLabel table (replay of 38690038228 shapes)');
    const rows = new Map<string, number>();
    for (const [t, a] of run.assessed) {
      const test = t as { title: string; status: string };
      const key = `${test.title.replace(/ \d+$/, '')} | ${test.status} | ${a.label}${a.signatureId ? ` (${a.signatureId})` : ''}`;
      rows.set(key, (rows.get(key) ?? 0) + 1);
    }
    for (const [k, n] of [...rows].sort()) out(`  ${String(n).padStart(3)}  ${k}`);
    out('\nCluster header category vs per-test label (the header is unchanged; shown to expose disagreements)');
    const catByTest = new Map<unknown, string>([...run.details, ...run.flaky].map((d) => [d.test, d.category]));
    const pairs = new Map<string, number>();
    for (const [t, a] of run.assessed) {
      const k = `header category ${catByTest.get(t)} | label ${a.label}`;
      pairs.set(k, (pairs.get(k) ?? 0) + 1);
    }
    for (const [k, n] of [...pairs].sort()) out(`  ${String(n).padStart(3)}  ${k}`);
  }
  if (wantHtml) {
    const cases: Array<[string, Spec[]]> = [
      ['NO FAILURES', []],
      ['MIXED', [
        { file: 'tests/ui/deals/deals.spec.ts', title: 'locator only', status: 'failed', error: "Error: strict mode violation: getByRole('button') resolved to 2 elements" },
        rep500('01403004'),
        { file: 'tests/ui/meetings/m.spec.ts', title: 'meeting from lead', status: 'failed', error: MEETING_ERR('lead'), misc: m422('lead') },
        { file: 'tests/ui/tasks/t.spec.ts', title: 'flaky one', status: 'flaky', error: 'Error: widget not saved' },
      ]],
      ['ENVIRONMENT-DOMINATED', replay()],
    ];
    for (const [name, specs] of cases) {
      const r = build(specs);
      const noCause = tpl.htmlReadable(r.ctxFor(false));
      const withCause = tpl.htmlReadable(r.ctxFor(true));
      out(`\n=== ${name}: ${normHtml(withCause) === normHtml(noCause) ? 'identical apart from new fragments' : 'DIFFERS'}; new fragments:`);
      const frags = fragments(withCause);
      if (frags.length === 0) out('  (none)');
      for (const f of frags.slice(0, name === 'ENVIRONMENT-DOMINATED' ? 6 : 12)) out(`  ${f.slice(0, 900)}`);
      if (frags.length > 6 && name === 'ENVIRONMENT-DOMINATED') out(`  … ${frags.length - 6} more (one badge and one evidence block per failure)`);
    }
  }

  const replayIdx = process.argv.indexOf('--replay');
  if (replayIdx > 0) {
    const specs = JSON.parse(fs.readFileSync(process.argv[replayIdx + 1], 'utf-8')) as Spec[];
    const r = build(specs);
    const tplR = new EmailTemplate();
    const snap = (withC: boolean): string => {
      const ctx = r.ctxFor(withC);
      const input: NotificationInput = { jsonReportPath: 'x', env: 'staging', branch: 'sandbox', buildNumber: '1', buildUrl: 'u', gitCommit: 'abc1234', triggeredBy: 't', runSource: 'github-actions' };
      return JSON.stringify({ verdict: ctx.verdict, health: ctx.health, counts: [ctx.report.total, ctx.report.passed, ctx.report.failed, ctx.report.flaky], dedup: computeNotificationDedupKey(input, ctx.report), subject: tplR.subject(ctx), unexpected: ctx.miscErrors?.unexpectedErrors });
    };
    const before = snap(false);
    const after = snap(true);
    out(`\nreplay computed fields (verdict, health, counts, dedup key, subject, unexpectedErrors) before/after: ${before === after ? 'IDENTICAL' : 'DIFFERENT'}`);
    out(`  ${tplR.subject(r.ctxFor(true))}`);
    const rows = new Map<string, number>();
    for (const [t, a] of r.assessed) {
      const test = t as { title: string; status: string };
      const key = `${test.status} | ${a.label}${a.signatureId ? ` (${a.signatureId})` : ''}`;
      rows.set(key, (rows.get(key) ?? 0) + 1);
    }
    out(`\nReplay of ${process.argv[replayIdx + 1]}: ${r.report.failed} failed / ${r.report.flaky} flaky`);
    for (const [k, n] of [...rows].sort()) out(`  ${String(n).padStart(3)}  ${k}`);
    out(`  banner: ${r.summary.dominant ? `${r.summary.dominant.count} of ${r.summary.dominant.total} share ${r.summary.dominant.title}` : 'none'}`);
    const unc = new Map<string, number>();
    for (const a of r.assessed.values()) if (a.label === 'unclassified') unc.set(a.evidence[0].slice(0, 110), (unc.get(a.evidence[0].slice(0, 110)) ?? 0) + 1);
    for (const [t, a] of r.assessed) {
      const x = t as { title: string; file: string };
      if (a.label === 'test-or-code-suspected' || (a.label === 'unclassified' && /timeout/.test(a.evidence[0]))) {
        out(`  ${a.label}: ${path.basename(x.file)} — ${x.title.trim().slice(0, 90)} [${a.evidence[0].slice(0, 60)}]`);
      }
    }
    if (process.argv.includes('--detail')) {
      out('  per test (status | label | signature | file | title | evidence lines):');
      for (const [t, a] of r.assessed) {
        const x = t as { title: string; file: string; status: string };
        out(`    ${x.status} | ${a.label} | ${a.signatureId ?? '-'} | ${path.basename(x.file)} | ${x.title.trim().slice(0, 80)} | ${a.evidence.join(' // ').slice(0, 400)}`);
      }
    }
    if (process.argv.includes('--detail')) {
      out('  clusters of 2+ tests (signal type | header category | size | members as label):');
      for (const c of r.clusters.filter((k) => k.tests.length > 1)) {
        out(`    ${c.signalType} | ${c.category} | ${c.tests.length} | ${c.tests.map((t) => `${t.title.trim().slice(0, 50)} [${r.assessed.get(t)?.label}]`).join(' ; ')}`);
      }
    }
    const snapIdx = process.argv.indexOf('--snapshot');
    if (snapIdx > 0) fs.writeFileSync(process.argv[snapIdx + 1], JSON.stringify({ fixture: computedSnapshot(r), synthetic: computedSnapshot(run) }, null, 1));
    out('  unclassified, first evidence line:');
    for (const [k, n] of [...unc].sort()) out(`    ${String(n).padStart(3)}  ${k}`);
  }

  out(failures === 0 ? '\ncheck:failure-labels — all checks passed' : `\ncheck:failure-labels — ${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
