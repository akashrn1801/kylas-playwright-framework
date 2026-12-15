import * as fs from 'fs';
import * as path from 'path';
import { passRatePercent } from './RunHistory';

// WHY: Confirmed live (2026-07-14, isolated no-login test run against a
// throwaway config) — Playwright's JSON reporter does NOT strip terminal
// ANSI color escape codes from error.message/error.stack (e.g. the raw
// "[2mexpect([22m..." sequences a terminal renders as dim/colored
// text). Left in, these render as garbage characters in an HTML email and can
// break exact-string clustering in FailureAnalyzer (two failures with the
// same real message would only match if both retain identical escape codes,
// which isn't guaranteed). Strip once, here, before anything downstream sees
// the text — not a cosmetic-only concern.
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;
function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

// Module directory names, read from the disk next to this source tree (tests/ui/<dir>, tests/rbac/<dir>, tests/rbac/<name>.rbac.spec.ts). The shared
// formFields directory is the Field-Limit feature, not a module. `setup` only groups the modules of the Setup pages (tests/<side>/setup/billing/),
// so the folders inside it are the modules (2026-12-09: Billing moved under Setup and must stay "Billing"). Cached for the default root only; an
// unreadable root gives [].
let moduleDirCache: string[] | null = null;
export function moduleDirNames(testsRoot?: string): string[] {
  if (!testsRoot && moduleDirCache) return moduleDirCache;
  const root = testsRoot ?? path.join(__dirname, '..', '..', 'tests');
  const names = new Set<string>();
  for (const side of ['ui', 'rbac']) {
    try {
      for (const e of fs.readdirSync(path.join(root, side), { withFileTypes: true })) {
        if (e.isDirectory() && e.name === 'setup') {
          for (const inner of fs.readdirSync(path.join(root, side, e.name), { withFileTypes: true })) if (inner.isDirectory()) names.add(inner.name);
        } else if (e.isDirectory()) names.add(e.name);
        else if (/\.(rbac\.)?spec\.ts$/.test(e.name)) names.add(e.name.replace(/\.(rbac\.)?spec\.ts$/, ''));
      }
    } catch {
      /* no such side: nothing to add */
    }
  }
  names.delete('formFields');
  const list = [...names];
  if (!testsRoot) moduleDirCache = list;
  return list;
}

/** The module directory a Field-Limit entity belongs to: the entity itself, its plural (+s) or its -y -> -ies plural, compared without case; null when none exists. */
export function resolveFieldLimitEntity(entity: string, dirs: string[]): string | null {
  const e = entity.toLowerCase();
  const candidates = [e, `${e}s`, ...(e.endsWith('y') ? [`${e.slice(0, -1)}ies`] : [])];
  for (const c of candidates) {
    const hit = dirs.find((d) => d.toLowerCase() === c);
    if (hit) return hit;
  }
  return null;
}

// WHY extracted as its own exported function (2026-09-03): this was
// previously inlined directly inside parse()'s moduleMap-building loop —
// the ONLY place a test's module name/type ever got derived. The new
// skipped-tests email section (EmailTemplate.ts's buildSkippedTestsSection())
// needs the identical derivation to label each skipped test the same way
// Module Analytics already labels every other test — reusing this function
// keeps both in agreement by construction instead of risking two
// independently-maintained copies of the same regex drifting apart.
export function deriveModuleFromFile(file: string, dirs: string[] = moduleDirNames()): { name: string; type: 'UI' | 'RBAC' | 'Other' } {
  const fp = file || '';
  const type: 'UI' | 'RBAC' | 'Other' = fp.includes('rbac') ? 'RBAC' : fp.includes('ui') ? 'UI' : 'Other';
  const match = fp.match(/(?:tests\/)?(ui|rbac)\/(?:setup\/)?([^/]+)/);
  let rawName = match ? match[2].replace(/\.(rbac\.)?spec\.ts$/, '') : 'other';

  // WHY (2026-09-28, Form Field Limit feature): unlike every other module,
  // this feature's UI specs all share ONE directory
  // (tests/ui/formFields/<entity>FieldLimits.spec.ts) instead of each
  // entity getting its own tests/ui/<entity>/ directory — so the
  // directory-derived name above is the generic feature name "formFields",
  // not a real per-entity module. Confirmed live: an 18-test run spanning
  // all 6 entities collapsed into one indistinguishable "UI:FormFields"
  // row. When the directory-derived name is exactly "formFields", fall
  // back to the FILENAME itself (which still carries the real entity name)
  // — generic, not hardcoded to any one entity, so it also covers any
  // future entity added the same way.
  let isFieldLimitFile = false;
  if (rawName.toLowerCase() === 'formfields' && match) {
    isFieldLimitFile = true;
    const filenameOnly = fp.split('/').pop() || '';
    rawName = filenameOnly.replace(/\.(rbac\.)?spec\.ts$/, '');
  }
  // Strip the feature-specific filename suffix so the UI side
  // ("leadFieldLimits") and RBAC side ("leadFormFields") of the SAME
  // entity normalize to the identical bare name ("lead") — otherwise the
  // two sides of one entity would still show as separate module rows.
  rawName = rawName.replace(/(FieldLimits|FormFields)$/i, '');

  // WHY a rule read from the disk, not a hand-kept map (2026-12-08): the per-entity Field-Limit filenames use the SINGULAR entity name
  // (leadFieldLimits.spec.ts -> "lead") while every module directory is the plural (tests/ui/leads/), irregular for company -> companies. The entity
  // is resolved against the module directories that exist under tests/ (resolveFieldLimitEntity), so a new entity needs no code edit. When nothing
  // matches the raw name is kept (the email still goes out) and `npm run check:modules` fails with the file and the names it tried.
  if (isFieldLimitFile) rawName = resolveFieldLimitEntity(rawName, dirs) ?? rawName;

  // KNOWN, DELIBERATELY-NOT-FIXED DISPLAY QUIRKS (documented here 2026-09-30
  // after being surfaced for the first time by docs/CONTRIBUTING_TESTS.md's
  // E6 doc-auto-generation script comparing this function's real output
  // against the old hand-written README module table):
  //
  // 1. This only capitalizes the FIRST character of the raw directory name
  //    — it does not know about spaces, hyphens, or ampersands a human
  //    would use in prose. Two real, confirmed consequences:
  //    - `tests/ui/call-logs/` (hyphenated directory) renders as
  //      "Call-logs", not "Call Logs".
  //    - `tests/ui/productsAndServices/` (camelCase directory) renders as
  //      "ProductsAndServices", not "Products & Services".
  //    Every other display of these module names elsewhere in this repo
  //    (README prose, this file's own comments, test-label prefixes)
  //    uses the human-friendly form — only THIS function's OWN output
  //    (Module Analytics, the "CI Job Stats"/"Job Time Overlaps" sections,
  //    and anything else reading `ParsedReport.modules[].name`) shows the
  //    literal directory-derived form.
  // 2. `login.spec.ts` genuinely lives in `tests/ui/dashboard/` (see that
  //    file's own header for why — it deliberately doesn't use the shared
  //    fixture system, but its FILE PATH still puts it under the Dashboard
  //    directory) — so this function has always merged Login's own test
  //    count into the "Dashboard" row, never shown it separately. README's
  //    former hand-maintained module table drew a manual distinction this
  //    function has never actually been able to see.
  //
  // WHY left as documented quirks, not fixed, despite being easy to
  // mechanically patch (a display-name lookup table, the same shape as
  // a display-name lookup table): this function's OUTPUT is
  // persisted verbatim into `ci/reporting-history`'s per-run records
  // (`RunHistoryRecord.modules[]`), and every trend/recurring-flaky/
  // stability computation in `RunHistory.ts` keys off `${type}:${name}`.
  // Changing the display name today would silently break trend continuity
  // for these modules across the transition (a "Call-logs" history and a
  // "Call Logs" history would never match each other), for a
  // COSMETIC-only gain — a real, non-trivial ripple effect this function's
  // own callers don't protect against. Revisit deliberately, with an
  // explicit history-migration plan, if this is ever worth fixing — do not
  // patch it as a quick side-fix to something else the way it was almost
  // introduced during unrelated doc-generation work.
  const canonicalName = rawName.charAt(0).toUpperCase() + rawName.slice(1);
  // WHY a suffixed sub-label rather than a full merge into the bare entity
  // name: these are a materially different test category (field-limit
  // validation, not the base CRUD suite) with their own failure/flake
  // characteristics — collapsing them into the exact same row as e.g.
  // "Leads" would hide that signal. This still visibly groups under the
  // same entity name (sorts adjacent, shares the base word) rather than
  // reading as an unrelated module, while keeping the existing UI/RBAC
  // split (driven by `type`, unchanged) intact for each.
  const name = isFieldLimitFile ? `${canonicalName} — Field Limits` : canonicalName;
  return { name, type };
}

// Flaky tests (passed on an in-job retry) a run may contain and still read green; above it the run is amber. Shared with AutomationHealth.
export const FLAKY_BUDGET = 3;

export interface ErrorLocation {
  file: string;
  line: number;
  column: number;
}

export interface TestResult {
  title: string;
  // The line of the test declaration in its spec file (for the copy-paste rerun command); absent in old reports.
  line?: number;
  status: 'passed' | 'failed' | 'skipped' | 'flaky';
  duration: number;
  // WHY: full, untruncated, ANSI-stripped error message. Truncation for
  // display now happens at render time in EmailTemplate, not here — an
  // earlier version truncated to 300 chars at parse time, which is fine for
  // display but throws away exactly the detail FailureAnalyzer needs to tell
  // two genuinely different failures apart when their first 300 chars match
  // (e.g. two "toBeVisible" timeouts on different locators past char 300).
  error?: string;
  // WHY: Confirmed live in the same schema check — Playwright's raw JSON
  // includes error.stack and error.location (file/line/column) alongside
  // error.message; ReportParser previously discarded both. FailureAnalyzer
  // uses these for same-stack-location clustering, a real signal distinct
  // from message-text matching.
  errorStack?: string;
  errorLocation?: ErrorLocation;
  retries: number;
  // How many of those `retries` are the rerun shard's attempt (results flagged `rerun`), not in-job retries.
  rerunAttempts?: number;
  // What the FIRST run (every in-job attempt, before any rerun) made of the test. Equal to `status` for a test the rerun
  // shard did not touch; for one it did, `status` is the result after the rerun and this keeps the first view (ADR 0015,
  // amended 2026-11-24). 'skipped' = it did not run (or was skipped) in the first run. Absent = same as `status`.
  firstRunStatus?: 'passed' | 'flaky' | 'failed' | 'skipped';
  // It did not run in the first run (serial dependent, cut-off shard) and was not skipped on purpose; it may have run on the rerun
  // (then `status` is passed or failed). `firstRun.didNotRun` counts these, so a dependent that fails on the rerun is not a skip.
  notRunInFirstRun?: boolean;
  // Passed on the rerun shard after failing every first-run attempt or passing only on an in-job retry: `status` is
  // 'passed' (a rerun pass counts as Passed after the rerun), `firstRunStatus` says what it was before.
  passedOnRerun?: boolean;
  // passedOnRerun, and it had failed EVERY first-run attempt (firstRunStatus 'failed'): worded "recovered on rerun"
  // instead of "passed on retry". A test that passed on an in-job retry is false.
  recoveredOnRerun?: boolean;
  // Status 'skipped' without a skip/fixme annotation or declared skip: the test never ran (serial dependent after a
  // failure, tests of a cut-off shard). It never failed, but the run did not verify it, so the run is never green.
  didNotRun?: boolean;
  // passedOnRerun, and it had passed on an in-job retry in the first run (firstRunStatus 'flaky'): resolved, it does not
  // by itself keep the run from being green. (A recoveredOnRerun test does: it had failed every first attempt.)
  flakyPassedOnRerun?: boolean;
  // Passed, but only on the rerun shard: it never ran in the first run (did not run -> passed on rerun). Also never green.
  ranOnlyOnRerun?: boolean;
  file: string;
  // WHY: repo-relative path to the failure's trace.zip, e.g.
  // "test-results/qa/rbac-deals.rbac-.../trace.zip" — sourced from Playwright's
  // own JSON report attachments array (already absolute paths on disk), not
  // reconstructed from the test title. A relative path is what actually matches
  // what a reader finds after downloading/extracting the CI artifact zip; an
  // absolute path from the CI runner's filesystem would be meaningless to them.
  // Undefined when no trace was captured (e.g. a test that failed before any
  // browser context existed) — callers must handle that, not assume presence.
  tracePath?: string;
  // WHY added 2026-08-24: confirmed live against a real failed test's raw JSON
  // (prod run, 2026-07-31) that Playwright generates a ready-made, ANSI-colored
  // code-context block around the failing line (a few lines either side, with a
  // `^` pointer at the exact column) as error.snippet — this was never captured
  // before. ANSI-stripped the same way error.message/stack already are.
  errorSnippet?: string;
  // WHY added 2026-08-24: confirmed live that results[].errors[] (PLURAL, an
  // array) can contain a more specific, more useful message than
  // results[].error (singular — the FIRST entry) — a real example (a flaky
  // quotations test) had error.message = the generic "Test timeout of
  // 480000ms exceeded," while errors[1].message was the actual, specific,
  // actionable cause thrown by application code moments before the timeout.
  // error/errorStack/errorLocation above are deliberately left untouched
  // (still sourced from lastResult only) to avoid changing any existing
  // consumer's behavior (FailureAnalyzer's classification/clustering) — this
  // is a new, additive field for FailureDetailBuilder to read the full
  // sequence from, never a replacement of the existing ones.
  allErrors: string[];
  // WHY added 2026-08-24: confirmed live that Playwright attaches 1+
  // screenshots (sometimes several per failing attempt) beyond the trace —
  // never read before this. Sourced from the same traceSourceResult used for
  // tracePath (the failing attempt for a flaky test, not the passing retry).
  screenshotPaths: string[];
  // WHY added 2026-08-24: confirmed live that Playwright attaches a text/YAML
  // accessibility-tree snapshot of page state at the moment of failure
  // (attachment name "error-context") — a genuinely different, often more
  // useful artifact than a screenshot for a locator/timeout failure. Never
  // read before this.
  errorContextPath?: string;
  // WHY added 2026-09-03 — confirmed live against two real skipped tests
  // (one conditional `test.skip(condition, reason)`, one unconditional
  // `test.skip('title', fn)`) that Playwright's raw JSON already carries the
  // real reason string via test.annotations[] (type 'skip'), never read
  // before this. Only ever populated for status === 'skipped'; undefined
  // for every other status, and undefined (not a fabricated placeholder)
  // when a skip genuinely has no reason — confirmed live that an
  // unconditional test.skip('title', fn) produces an annotation with no
  // `description` field at all, unlike the conditional form.
  skipReason?: string;
}

export interface ModuleStats {
  name: string;
  type: 'UI' | 'RBAC' | 'Other';
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  // WHY: previously always 0 (see syncHistory.ts's old WHY comment) — "Report
  // Parser doesn't track per-module duration today." Fixed here by summing
  // each result's own duration into its module bucket, which was already
  // computed per-test and simply never accumulated. Needed for per-module
  // health/trend and for the Module Analytics "time" column on the target
  // feature list.
  duration: number;
  // WHY added 2026-09-29 (Phase 3 reporting enhancement, item 3): a
  // module's own aggregate `duration` above tells you a module is slow, but
  // not WHICH test(s) inside it are the actual drag — a module could be slow
  // because every test is moderately slow, or because one single outlier
  // test dominates the total. Top 3 (not top 1, not the full list) — enough
  // to distinguish "one outlier" from "broadly slow module" without making
  // this a second copy of the whole module's test list. Same `TestResult[]`
  // shape the report-level `slowestTests`/`slowestTestsTop20` already use,
  // for consistency rather than a lighter, separate display-only type.
  slowestTests: TestResult[];
  // The first run's view of this module (before any rerun) and how many of its tests passed only on the rerun. `passed`,
  // `failed` and `flaky` above are the counts AFTER the rerun; history trends and "unstable this run" use these.
  firstRun: { passed: number; failed: number; flaky: number };
  passedOnRerun: number;
  // Tests that did not pass in the first run (failed every attempt, or did not run) and passed on the rerun: the "Rerun" column of the all-modules table.
  passedOnlyOnRerun: number;
  // WHY added 2026-09-29 (Phase 3 reporting enhancement, item 4a): the
  // whole-run `totalRetries`/`retriesFromNonCleanTests`/
  // `retriesFromCleanSweeps` split (see ParsedReport's own WHY comment for
  // the full mechanism/incident) answers "how much retrying happened
  // overall" but not "which module is actually causing it" — a run-wide
  // number can't tell a reader whether one `.serial`-mode file is
  // responsible for the bulk of it or it's spread evenly. Same
  // genuine-vs-swept split as the whole-run fields, computed per module in
  // the identical single pass, for the identical reason: a module full of
  // tests swept into ANOTHER test's serial-block retry (itself never
  // failing) must not look the same as a module whose own tests are
  // genuinely flaky/failing and retrying.
  totalRetries: number;
  retriesFromNonCleanTests: number;
  retriesFromCleanSweeps: number;
  // The same split counted in TESTS, not attempts (2026-11-26, build #242: "1 genuine, 3 swept" counted attempts and read as tests): tests that needed
  // a retry (failed, flaky or passed only on the rerun) and tests that passed every attempt but re-ran because they share a serial block with one that did.
  testsNeedingRetry: number;
  testsSweptByRetry: number;
}

export interface ParsedReport {
  total: number;
  // Tests that passed without an in-job retry, plus those that passed on the rerun shard. A flaky test (passed on an in-job
  // retry) is counted in `flaky`, not here; `finalPassed` adds them.
  passed: number;
  // FINAL outcome (ADR 0015, second amendment 2026-11-24): every test that ultimately passed, whether clean, after an in-job retry
  // (flaky) or on the rerun = passed + flaky. The Passed tile, the "Final result" column, the health pass-rate factor and the
  // subject read it; `flaky` and `passedOnRerunTests` stay as instability signals INSIDE it.
  finalPassed: number;
  failed: number;
  skipped: number;
  // Of `skipped`, the tests that were not deliberately skipped (see TestResult.didNotRun); and tests that passed only on the rerun.
  didNotRun: number;
  ranOnlyOnRerun: number;
  // Tests that passed on the rerun shard (counted in `passed`): those that had failed every first attempt, and those that
  // had passed on an in-job retry (flakyPassedOnRerun). See TestResult.passedOnRerun. ADR 0015, amended 2026-11-24.
  recoveredOnRerun: number;
  flakyPassedOnRerun: number;
  passedOnRerunTests: TestResult[];
  // The first run's counts, before any rerun. `passed`/`failed`/`flaky` are the counts AFTER the rerun (a rerun pass is a
  // pass); `firstRun.passed` is "passed first time" and drives the pass-rate tile, its delta and the history trends.
  firstRun: { passed: number; failed: number; flaky: number; skipped: number; didNotRun: number };
  flaky: number;
  duration: number;
  startTime: string;
  endTime: string;
  // The tests window (2026-11-26): first attempt start to last attempt end across every result of the merged report, so
  // it excludes the jobs before the shards (detect, renew-session, install) and the merge after them. `startTime`/
  // `endTime` above stay the report's own (merged stats.startTime + stats.duration) for history and freshness.
  // `testsWindowSource` says where it came from: 'results' (the attempts' own times) or 'stats' (an old or synthetic
  // report without per-attempt times: the stats window).
  testsStart: string;
  testsEnd: string;
  testsWindowSource: 'results' | 'stats';
  status: 'passed' | 'failed' | 'unstable' | 'no-tests-executed';
  failedTests: TestResult[];
  flakyTests: TestResult[];
  // WHY added 2026-09-03: the count was always derived (`skipped` above),
  // but the underlying filtered TestResult[] — same shape already kept for
  // failedTests/flakyTests — was computed just to be counted, then
  // discarded. Without this, the email could say "2 Skipped" with no way
  // for a reader to tell whether that's an expected, documented skip or
  // something worth investigating.
  skippedTests: TestResult[];
  passRate: number;
  modules: ModuleStats[];
  slowestTests: TestResult[];
  // WHY: top-20, not top-5 — feeds RunHistory's per-test slow-test-regression
  // tracking (needs more depth than the email's own top-5 display), computed
  // from the same sort as slowestTests so the work isn't done twice.
  slowestTestsTop20: TestResult[];
  uiCount: number;
  rbacCount: number;
  totalRetries: number;
  // WHY this split, not just totalRetries (2026-09-29, real confusion this
  // caused — user-reported: "222 retries recorded, but only 8 failed + 30
  // flaky (38 non-clean-first-try tests) — that doesn't reconcile"):
  // totalRetries sums `allResults.length - 1` across EVERY test, including
  // ones that themselves passed on every attempt they were ever recorded
  // for. That happens for real, at scale, whenever any file uses
  // `test.describe.configure({ mode: 'serial' })` — Playwright retries the
  // WHOLE serial block on ANY single test's failure, re-running every test
  // in it (already-passed ones included), each contributing its own
  // `retries >= 1` despite never itself having failed (confirmed and
  // already documented independently for quotations.spec.ts's identical
  // shape — see docs/known-issues/reporting-and-notifications.md's retry-count entry). 222 is
  // arithmetically correct; it just isn't what a reader expecting "222
  // individually-retried tests" would assume. Splitting into genuine
  // (failed/flaky tests' own retries) vs. swept (passed tests' retries,
  // caused by someone ELSE's failure in the same serial block) lets the
  // email state the real reconciliation instead of a bare, confusing total.
  retriesFromNonCleanTests: number;
  retriesFromCleanSweeps: number;
  // The same split in tests (see ModuleStats.testsNeedingRetry).
  testsNeedingRetry: number;
  testsSweptByRetry: number;
  // Part of totalRetries that is the rerun shard's own attempt (a result flagged `rerun`), not an in-job retry.
  retriesFromRerun: number;
  // WHY: sourced from Playwright's own raw.config — real, not guessed. Feeds
  // the new Environment Info block (browsers actually exercised, worker
  // count Playwright itself resolved, and the Playwright version that
  // produced this exact report — useful when an old report's shape doesn't
  // match current code).
  playwrightVersion?: string;
  workers?: number;
  projects: string[];
  // WHY added 2026-09-09 (feeds RunHistory's deriveTestScope() — the
  // "Suite Drift Detected" false-alarm fix): the RAW spec title for every
  // test in this report, tags fully intact — deliberately NOT the same
  // strings as results[].title above, which strips the FIRST leading tag
  // only (`spec.title.replace(/^@\w+\s*/g, '')`, confirmed non-global in
  // effect since `^` anchors once) for display purposes and therefore
  // cannot be used to reconstruct a test's full tag set. Kept as its own
  // field rather than changing results[].title's existing behavior — that
  // field has many existing display consumers already relying on its
  // partially-detagged shape; this is purely additive.
  allTestTitlesRaw: string[];
}

// WHY: Playwright exports types for its live Reporter API (@playwright/test/reporter's
// Suite/TestCase/TestResult), but NOT for the on-disk JSON reporter file format this
// class actually parses — that's a separate serialization with its own shape. These
// interfaces capture exactly the fields this file reads (confirmed against real report
// output), so `any` isn't needed to walk the tree.
interface PlaywrightJsonProject {
  name?: string;
}

interface PlaywrightJsonReportConfig {
  projects?: PlaywrightJsonProject[];
  version?: string;
  workers?: number;
}

interface PlaywrightJsonReportStats {
  duration?: number;
  startTime?: string;
}

interface PlaywrightJsonErrorLocation {
  file: string;
  line: number;
  column: number;
}

interface PlaywrightJsonError {
  message?: string;
  value?: string;
  stack?: string;
  location?: PlaywrightJsonErrorLocation;
  // WHY added 2026-08-24: see TestResult.errorSnippet's WHY comment — this is
  // real, confirmed-present raw JSON shape, not a guess.
  snippet?: string;
}

interface PlaywrightJsonAttachment {
  name: string;
  path?: string;
}

interface PlaywrightJsonTestResult {
  status?: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  duration?: number;
  // ISO time the attempt started (every real Playwright JSON result has it); read only for the tests window
  startTime?: string;
  error?: PlaywrightJsonError;
  // WHY added 2026-08-24: see TestResult.allErrors's WHY comment — this is a
  // real, separate array sibling to the singular `error` field above,
  // confirmed present in real raw JSON output.
  errors?: PlaywrightJsonError[];
  attachments?: PlaywrightJsonAttachment[];
  // Set by scripts/combine-rerun.ts on a result appended from the rerun shard (ADR 0015).
  rerun?: boolean;
}

interface PlaywrightJsonAnnotation {
  type: string;
  description?: string;
}

interface PlaywrightJsonTest {
  // WHY: required, not optional — Playwright's JSON reporter always emits a status
  // for every test entry; the pre-existing call site (mapStatus below) never
  // defensively handled an absent value, confirming this was always assumed present.
  status: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  results?: PlaywrightJsonTestResult[];
  // WHY added 2026-09-03: see TestResult.skipReason's own WHY comment —
  // confirmed live present at this (test) level, not just per-result.
  annotations?: PlaywrightJsonAnnotation[];
  expectedStatus?: string;
}

interface PlaywrightJsonSpec {
  title: string;
  line?: number;
  tests?: PlaywrightJsonTest[];
}

interface PlaywrightJsonSuite {
  file?: string;
  specs?: PlaywrightJsonSpec[];
  suites?: PlaywrightJsonSuite[];
}

interface PlaywrightJsonReport {
  config?: PlaywrightJsonReportConfig;
  stats?: PlaywrightJsonReportStats;
  startTime?: string;
  suites?: PlaywrightJsonSuite[];
}

/** First attempt start and last attempt end over every result in the report, or null when no attempt carries a start time. */
function testsWindowOf(node: unknown): { start: number; end: number } | null {
  let start = Infinity;
  let end = -Infinity;
  const visit = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const o = n as { results?: PlaywrightJsonTestResult[]; suites?: unknown[]; specs?: unknown[]; tests?: unknown[] };
    for (const r of o.results ?? []) {
      const t = r.startTime ? Date.parse(r.startTime) : NaN;
      if (!Number.isFinite(t)) continue;
      start = Math.min(start, t);
      end = Math.max(end, t + (r.duration ?? 0));
    }
    for (const child of [...(o.suites ?? []), ...(o.specs ?? []), ...(o.tests ?? [])]) visit(child);
  };
  visit(node);
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : null;
}

export class ReportParser {
  private testsWindow(raw: PlaywrightJsonReport): { start: string; end: string } | null {
    const w = testsWindowOf(raw);
    return w ? { start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString() } : null;
  }

  parse(jsonReportPath: string): ParsedReport {
    if (!fs.existsSync(jsonReportPath)) {
      throw new Error(`Report not found: ${jsonReportPath}`);
    }
    const raw = JSON.parse(fs.readFileSync(jsonReportPath, 'utf-8')) as PlaywrightJsonReport;
    const { results, rawTitles: allTestTitlesRaw } = this.extractResults(raw);
    const total = results.length;
    const passed = results.filter((r) => r.status === 'passed').length;
    const failed = results.filter((r) => r.status === 'failed').length;
    const skipped = results.filter((r) => r.status === 'skipped').length;
    const flaky = results.filter((r) => r.status === 'flaky').length;
    const finalPassed = passed + flaky;
    // WHY: Confirmed live (2026-07-07 sandbox Build, commit c82d9d2) — summing
    // every test's own duration double-counts time whenever workers run tests
    // concurrently (each overlapping test's time gets added, not overlapped).
    // raw.stats.duration is Playwright's own measured wall-clock duration —
    // verified against a live run: matched Playwright's own "Total time"
    // output to within a second, while the summed value was ~2x too high
    // (reported email showed 4h35m for a run that actually took 2h31m).
    const duration = raw.stats?.duration ?? results.reduce((sum, r) => sum + r.duration, 0);
    const didNotRun = results.filter((r) => r.didNotRun).length;
    const ranOnlyOnRerun = results.filter((r) => r.ranOnlyOnRerun).length;
    const flakyPassedOnRerun = results.filter((r) => r.flakyPassedOnRerun).length;
    const recoveredOnRerun = results.filter((r) => r.recoveredOnRerun).length;
    const passedOnRerunTests = results.filter((r) => r.passedOnRerun);
    // First-run view; without a rerun it is exactly the counts above.
    const firstOf = (r: TestResult): NonNullable<TestResult['firstRunStatus']> => r.firstRunStatus ?? (r.status === 'failed' ? 'failed' : r.status === 'flaky' ? 'flaky' : r.status === 'passed' ? 'passed' : 'skipped');
    const firstRun = {
      passed: results.filter((r) => firstOf(r) === 'passed').length,
      failed: results.filter((r) => firstOf(r) === 'failed').length,
      flaky: results.filter((r) => firstOf(r) === 'flaky').length,
      skipped: results.filter((r) => firstOf(r) === 'skipped' && !r.notRunInFirstRun).length,
      didNotRun: results.filter((r) => r.notRunInFirstRun).length,
    };
    const failedTests = results.filter((r) => r.status === 'failed');
    const flakyTests = results.filter((r) => r.status === 'flaky');
    const skippedTests = results.filter((r) => r.status === 'skipped');
    // WHY 'no-tests-executed' (confirmed live, sandbox Build #167, commit
    // f22653a2, 2026-09-08): a GitHub Actions job killed by the 6-hour job
    // timeout mid-run can leave behind a STALE results.json from an earlier,
    // harmless `playwright test --list` invocation in the same shell script
    // (used only to count tests for dynamic worker selection) — reproduced
    // live: `--list` goes through the exact same JSON reporter as a real run
    // and writes a full results.json with every listed test marked
    // 'skipped' and a near-zero duration, since nothing actually executed.
    // Before this fix, `failed > 0 ? 'failed' : flaky > 0 ? 'unstable' :
    // 'passed'` labeled that degenerate report 'passed' (0 failed, 0 flaky),
    // so the email showed "✅ PASSED" for a run where 0 of 499 tests ever
    // ran. A real run always has passed>0 (or failed/flaky>0) once any test
    // executes — passed===failed===flaky===0 with total>0 is only reachable
    // when nothing ran at all, so it must never be reported as a clean pass.
    const status: ParsedReport['status'] =
      total > 0 && passed === 0 && failed === 0 && flaky === 0
        ? 'no-tests-executed'
        : failed > 0
          ? 'failed'
          : firstRun.flaky > FLAKY_BUDGET || recoveredOnRerun > 0 || didNotRun > 0 || ranOnlyOnRerun > 0
            ? 'unstable' // colour by results only (2026-11-25): flaky within the budget stays green; above it, a test that failed every attempt, a test that did not run or ran only on the rerun is amber
            : 'passed';
    // WHY first-time, not after the rerun (e700d3a: a run with any test that did not pass first time never reads 100%): a
    // rerun pass is Passed in `passed`, but this tile says "Passed first time".
    const passRate = passRatePercent(firstRun.passed, total);
    // WHY: Confirmed live (same incident) — raw.startTime does not exist at
    // the top level of Playwright's JSON report, only raw.stats.startTime.
    // The old fallback to "now" silently produced the run's real END time
    // labeled as "start" (confirmed: matched exactly, to the second, against
    // a real run's reported email times — "start" was actually the real end,
    // and "end" was that mislabeled time plus the inflated summed duration).
    const startTime = raw.stats?.startTime || raw.startTime || new Date().toISOString();
    const endTime = new Date(new Date(startTime).getTime() + duration).toISOString();
    const window = this.testsWindow(raw);
    const moduleMap = new Map<string, ModuleStats>();
    // WHY a separate map, not pushed straight onto ModuleStats (2026-09-29):
    // keeps the raw per-test refs out of ModuleStats until the final sort —
    // ModuleStats is the exported, long-lived shape (serialized into
    // history/reports elsewhere); building its `slowestTests` in one pass at
    // the end avoids re-sorting on every push.
    const moduleTestsMap = new Map<string, TestResult[]>();
    for (const r of results) {
      const { name, type } = deriveModuleFromFile(r.file);
      const key = `${type}:${name}`;
      if (!moduleMap.has(key)) {
        moduleMap.set(key, {
          name,
          type,
          total: 0,
          passed: 0,
          failed: 0,
          flaky: 0,
          skipped: 0,
          duration: 0,
          slowestTests: [],
          firstRun: { passed: 0, failed: 0, flaky: 0 },
          passedOnRerun: 0,
          passedOnlyOnRerun: 0,
          totalRetries: 0,
          retriesFromNonCleanTests: 0,
          retriesFromCleanSweeps: 0,
          testsNeedingRetry: 0,
          testsSweptByRetry: 0,
        });
        moduleTestsMap.set(key, []);
      }
      const mod = moduleMap.get(key)!;
      mod.total++;
      mod.duration += r.duration;
      if (r.status === 'passed') mod.passed++;
      if (r.status === 'failed') mod.failed++;
      if (r.status === 'flaky') mod.flaky++;
      if (r.status === 'skipped') mod.skipped++;
      const first = firstOf(r);
      if (first === 'passed' || first === 'failed' || first === 'flaky') mod.firstRun[first]++;
      if (r.passedOnRerun) mod.passedOnRerun++;
      if (r.recoveredOnRerun || r.ranOnlyOnRerun) mod.passedOnlyOnRerun++;
      // WHY the identical genuine-vs-swept split as the whole-run
      // totalRetries/retriesFromNonCleanTests/retriesFromCleanSweeps
      // computed further below, just per-module (2026-09-29, Phase 3 item
      // 4a) — see ModuleStats.totalRetries' own WHY comment.
      mod.totalRetries += r.retries;
      if (r.status === 'failed' || r.status === 'flaky' || r.passedOnRerun) {
        mod.retriesFromNonCleanTests += r.retries;
        if (r.retries > 0) mod.testsNeedingRetry++;
      } else if (r.retries > 0) {
        mod.testsSweptByRetry++;
      }
      moduleTestsMap.get(key)!.push(r);
    }
    for (const mod of moduleMap.values()) {
      mod.retriesFromCleanSweeps = mod.totalRetries - mod.retriesFromNonCleanTests;
    }
    // WHY top 3, a named constant (2026-09-29): see ModuleStats.slowestTests'
    // own WHY comment for the reasoning behind 3, not 1 or the full list.
    const MODULE_SLOWEST_TOP_N = 3;
    for (const [key, mod] of moduleMap) {
      const modResults = moduleTestsMap.get(key) ?? [];
      mod.slowestTests = [...modResults].sort((a, b) => b.duration - a.duration).slice(0, MODULE_SLOWEST_TOP_N);
    }
    const modules = Array.from(moduleMap.values()).sort(
      (a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name)
    );
    const sortedByDuration = [...results].sort((a, b) => b.duration - a.duration);
    const slowestTests = sortedByDuration.slice(0, 5);
    const slowestTestsTop20 = sortedByDuration.slice(0, 20);
    const uiCount = results.filter((r) => r.file?.includes('ui')).length;
    const rbacCount = results.filter((r) => r.file?.includes('rbac')).length;
    const totalRetries = results.reduce((sum, r) => sum + r.retries, 0);
    const retriesFromNonCleanTests = results
      .filter((r) => r.status === 'failed' || r.status === 'flaky' || r.passedOnRerun)
      .reduce((sum, r) => sum + r.retries, 0);
    const retriesFromCleanSweeps = totalRetries - retriesFromNonCleanTests;
    const testsNeedingRetry = modules.reduce((n, m) => n + m.testsNeedingRetry, 0);
    const testsSweptByRetry = modules.reduce((n, m) => n + m.testsSweptByRetry, 0);
    const retriesFromRerun = results.reduce((sum, r) => sum + (r.rerunAttempts ?? 0), 0);
    const projects: string[] = Array.isArray(raw.config?.projects)
      ? [...new Set(raw.config.projects.map((p) => p.name).filter((name): name is string => Boolean(name)))] // a merged report has one config per shard job (build #239 listed "chromium" 11 times)
      : [];
    return {
      total,
      passed,
      finalPassed,
      failed,
      skipped,
      didNotRun,
      ranOnlyOnRerun,
      recoveredOnRerun,
      flakyPassedOnRerun,
      passedOnRerunTests,
      firstRun,
      flaky,
      duration,
      startTime,
      endTime,
      testsStart: window?.start ?? startTime,
      testsEnd: window?.end ?? endTime,
      testsWindowSource: window ? 'results' : 'stats',
      status,
      failedTests,
      flakyTests,
      skippedTests,
      passRate,
      modules,
      slowestTests,
      slowestTestsTop20,
      uiCount,
      rbacCount,
      totalRetries,
      retriesFromNonCleanTests,
      retriesFromCleanSweeps,
      testsNeedingRetry,
      testsSweptByRetry,
      retriesFromRerun,
      playwrightVersion: raw.config?.version,
      workers: raw.config?.workers,
      projects,
      allTestTitlesRaw,
    };
  }

  private extractResults(raw: PlaywrightJsonReport): { results: TestResult[]; rawTitles: string[] } {
    const results: TestResult[] = [];
    const rawTitles: string[] = [];
    const walkSuite = (suite: PlaywrightJsonSuite, file = '') => {
      const currentFile = suite.file || file;
      if (suite.specs) {
        for (const spec of suite.specs) {
          for (const test of spec.tests || []) {
            rawTitles.push(spec.title);
            const allResults = test.results || [];
            const lastResult = allResults[allResults.length - 1];
            // WHY: Derive status from the overall test outcome and last result:
            // - Playwright sets test.status = 'flaky' when it passed on retry
            // - Playwright sets test.status = 'unexpected' when it failed on all attempts
            // - Playwright sets test.status = 'expected' when it passed first time
            // - Using retries > 0 alone is wrong: a test that fails twice has retries=1
            //   but should be 'failed', not 'flaky'
            const status = this.mapStatus(test.status, lastResult?.status);
            // WHY a skipped test has 0 retries (email review 2026-11-03): a serial dependent that "did not run"
            // is recorded once per attempt as a `skipped` result (Playwright 1.60.0, checked live: results
            // [skipped, skipped] with retries=1). Counting that as a retry put never-executed tests into
            // retriesFromCleanSweeps, whose email text says "passed every attempt but were swept into another
            // test's serial-block retry" — false for a test that did not run — and inflated the Retries tile.
            const retries = status === 'skipped' ? 0 : allResults.length - 1;
            const rerunAttempts = status === 'skipped' ? 0 : allResults.filter((r) => r.rerun === true).length;
            // What the first run made of it: the results that are not the rerun shard's own attempt.
            // 'skipped' and 'interrupted' attempts are a test that did not run (serial dependent, cut-off shard), not a failure.
            // WHY an attempt "as expected" counts as passed (2026-11-25, build #239: Leads RBAC "3 of 40 failed first" while nothing failed): a test
            // that calls test.fail() (the known-bug tests L77/L79/L80) is expected to fail; Playwright reports it as `expected` although every
            // attempt's own status is `failed`. Reading the raw attempt status counted those 3 as failed in the first run, so the history
            // record said 937 passed / 4 failed while the run's own rerun summary said 940 / 1, and "Passed first time" and its trend were wrong.
            // A test.fail() test that PASSES (the product bug was fixed) has every attempt reported `failed` with "Expected to fail, but passed.": that attempt
            // is NOT as expected (build matrix scenario 68: it was counted passed first time while the final result said failed).
            const wasAsExpected = (r: { status?: string; error?: { message?: string } }): boolean =>
              r.status === 'passed' || (test.expectedStatus === 'failed' && r.status === 'failed' && !/Expected to fail, but passed/.test(r.error?.message ?? ''));
            const ranFirst = allResults.filter((r) => r.rerun !== true && r.status !== 'skipped' && r.status !== 'interrupted');
            const firstRunStatus: NonNullable<TestResult['firstRunStatus']> =
              ranFirst.length === 0 ? 'skipped' : ranFirst.some(wasAsExpected) ? (ranFirst.some((r) => !wasAsExpected(r)) ? 'flaky' : 'passed') : 'failed';
            // A rerun pass counts as Passed (ADR 0015, amended 2026-11-24): combine-rerun sets the test status to
            // 'expected', and these flags keep what it was before.
            const passedOnRerun =
              status === 'passed' &&
              lastResult?.rerun === true &&
              lastResult.status === 'passed' &&
              (firstRunStatus === 'failed' || firstRunStatus === 'flaky');
            const recoveredOnRerun = passedOnRerun && firstRunStatus === 'failed';
            // WHY: Confirmed live (2026-07-07 sandbox Build, commit c82d9d2) —
            // for a flaky test, lastResult is the PASSING retry, which has no
            // trace attachment (trace: 'retain-on-failure' only keeps traces
            // for failed attempts). That made trace links silently absent for
            // exactly the tests where they're most valuable — debugging why
            // something flaked, not just confirming a permanent failure.
            // Verified against real data: all 4 flaky tests in that run had a
            // trace on their failing attempt(s), none on the passing one.
            const traceSourceResult =
              status === 'flaky' || passedOnRerun
                ? [...allResults].reverse().find((r) => r.status !== 'passed')
                : lastResult;
            // WHY error/errorStack/errorLocation source from traceSourceResult,
            // NOT lastResult (changed 2026-08-24 — a real bug caught during
            // this redesign's own verification against real flaky-test data,
            // not theoretical): these three used to come from lastResult only,
            // which for a flaky test is the PASSING retry — meaning they were
            // always empty/undefined for every flaky test, exactly the same
            // "wrong attempt" mistake trace capture already had and was fixed
            // for above. Confirmed safe for existing consumers: FailureAnalyzer's
            // classifyFailure()/clusterFailures() only ever runs on
            // report.failedTests (hard failures, where traceSourceResult ===
            // lastResult already — zero behavior change there); the only
            // behavior change is exactly the intended one, giving flaky tests'
            // OWN failing-attempt detail for the first time.
            const rawMessage = traceSourceResult?.error?.message || traceSourceResult?.error?.value || undefined;
            const error = rawMessage ? stripAnsi(rawMessage) : undefined;
            const rawStack = traceSourceResult?.error?.stack;
            const errorStack = rawStack ? stripAnsi(rawStack) : undefined;
            const loc = traceSourceResult?.error?.location;
            const errorLocation: ErrorLocation | undefined = loc
              ? { file: loc.file, line: loc.line, column: loc.column }
              : undefined;
            const rawSnippet = traceSourceResult?.error?.snippet;
            const errorSnippet = rawSnippet ? stripAnsi(rawSnippet) : undefined;
            const allErrors = (traceSourceResult?.errors ?? [])
              .map((e) => e.message || e.value)
              .filter((m): m is string => Boolean(m))
              .map(stripAnsi);
            const deliberateSkip =
              test.expectedStatus === 'skipped' || (test.annotations ?? []).some((a) => a.type === 'skip' || a.type === 'fixme');
            // Flaky first (it passed on an in-job retry), and the last result is a passing rerun result.
            const flakyPassedOnRerun = passedOnRerun && firstRunStatus === 'flaky';
            const didNotRun = status === 'skipped' && !deliberateSkip;
            const notRunInFirstRun = firstRunStatus === 'skipped' && !deliberateSkip;
            const ranOnlyOnRerun = status === 'passed' && allResults.length > 0 && allResults.every((r) => r.rerun === true);
            // WHY three sources (2026-11-24, build #235: "No reason given" for an unconditional test.skip('title', fn)): the
            // conditional form and a describe-level skip carry the reason in the `skip` annotation's description, but
            // test.skip('title', fn) / test.fixme('title', fn) carry none. Checked with Playwright 1.60 (--list): the details form
            // test.skip('title', { annotation: { type: 'skip-reason', description } }, fn) adds a `skip-reason` annotation, which
            // scripts/check-test-conventions.ts now requires for every unconditional skip/fixme.
            const skipReason =
              status === 'skipped'
                ? (test.annotations ?? []).find((a) => (a.type === 'skip' || a.type === 'fixme') && a.description)?.description ??
                  (test.annotations ?? []).find((a) => a.type === 'skip-reason' && a.description)?.description
                : undefined;
            results.push({
              title: spec.title.replace(/^@\w+\s*/g, ''),
              ...(typeof spec.line === 'number' ? { line: spec.line } : {}),
              status,
              duration: lastResult?.duration || 0,
              error,
              errorStack,
              errorLocation,
              errorSnippet,
              allErrors,
              retries,
              ...(rerunAttempts > 0 ? { rerunAttempts } : {}),
              firstRunStatus,
              ...(notRunInFirstRun ? { notRunInFirstRun } : {}),
              ...(passedOnRerun ? { passedOnRerun } : {}),
              ...(recoveredOnRerun ? { recoveredOnRerun } : {}),
              ...(didNotRun ? { didNotRun } : {}),
              ...(flakyPassedOnRerun ? { flakyPassedOnRerun } : {}),
              ...(ranOnlyOnRerun ? { ranOnlyOnRerun } : {}),
              file: currentFile,
              tracePath: this.extractAttachmentPaths(traceSourceResult, 'trace')[0],
              screenshotPaths: this.extractAttachmentPaths(traceSourceResult, 'screenshot'),
              errorContextPath: this.extractAttachmentPaths(traceSourceResult, 'error-context')[0],
              skipReason,
            });
          }
        }
      }
      for (const child of suite.suites || []) walkSuite(child, currentFile);
    };
    for (const suite of raw.suites || []) walkSuite(suite);
    return { results, rawTitles };
  }

  // WHY: Confirmed live (2026-07-07 reporting overhaul, P3) — Playwright's own
  // JSON reporter already embeds each result's real attachment paths (absolute,
  // as written on the CI runner's disk). Convert to repo-relative so the path
  // shown in a report/email still means something after the CI runner is gone —
  // it should match what a reader finds inside the downloaded/extracted
  // test-results artifact zip, not a path that only ever existed on a machine
  // nobody can access anymore.
  // WHY generalized 2026-08-24 (was extractTracePath, trace-only): screenshot
  // and error-context attachments need the exact same absolute-to-repo-
  // relative conversion as trace did — one shared implementation instead of
  // three near-identical copies. Returns an array (not a single path) since a
  // failing attempt can carry more than one screenshot (confirmed live);
  // callers needing a single value (trace, error-context) take index [0].
  private extractAttachmentPaths(result: PlaywrightJsonTestResult | undefined, name: string): string[] {
    const matches = result?.attachments?.filter((a) => a.name === name && a.path) ?? [];
    return matches.map((a) => path.relative(process.cwd(), a.path!).split(path.sep).join('/'));
  }

  private mapStatus(
    testStatus: string,
    lastResultStatus?: string
  ): 'passed' | 'failed' | 'skipped' | 'flaky' {
    // WHY: Use Playwright's own test.status field as primary source of truth:
    // 'expected'   = passed first time → passed
    // 'flaky'      = failed then passed on retry → flaky
    // 'unexpected' = failed on ALL attempts → failed
    // 'skipped'    = skipped
    // lastResultStatus is used as a safety check for edge cases
    if (testStatus === 'expected') return 'passed';
    if (testStatus === 'flaky') return 'flaky';
    if (testStatus === 'skipped') return 'skipped';
    if (testStatus === 'unexpected') {
      // Double-check: if last result was 'passed', Playwright should have set flaky
      // but handle edge case where it didn't
      if (lastResultStatus === 'passed') return 'flaky';
      return 'failed';
    }
    return 'failed';
  }
}
