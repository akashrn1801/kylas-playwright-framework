/**
 * Pure logic for the rolling run-history ledger (P2 of the 2026-07-07 reporting
 * overhaul, extended 2026-07-14 with deeper multi-run trending). Deliberately
 * has NO git/filesystem/network dependency in this file — everything here
 * operates on plain strings/objects so it can be unit-verified without
 * touching a real repo. See scripts/syncHistory.ts for the git-facing wrapper
 * that actually persists this to the dedicated `ci/reporting-history` branch.
 *
 * WHY a dedicated branch instead of an artifact or an external store (S3 etc.):
 * see the WHY comment on HISTORY_BRANCH_NAME in scripts/syncHistory.ts for the
 * full tradeoff analysis. Short version — this repo already has a proven,
 * working CI-bot-commit pattern (staging.yml's promote-to-prod job), an external
 * store would be new infrastructure for a dataset that's only tens/hundreds of
 * KB, and an artifact-only approach silently loses history between runs since
 * CI runners don't share disk and artifacts aren't fetchable by a later run
 * without extra plumbing this repo doesn't have.
 */

export interface ModuleHistoryStats {
  name: string;
  // WHY: added 2026-07-14 — ReportParser keys modules by `${type}:${name}`
  // (e.g. distinct "UI:Leads" and "RBAC:Leads" entries both named "Leads"),
  // but this record previously stored only `name`. Two same-named modules of
  // different type would silently collide when looking up "the Leads module"
  // in history. Fixed by carrying `type` through and keying all trend lookups
  // on `${type}:${name}`, never bare `name`.
  type: string;
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  duration: number;
}

export interface DerivedTestScope {
  scope: string;
  // WHY this exists (2026-09-09): every non-comparison path this feature
  // can take must be explainable from the log, never a silent guess — see
  // deriveTestScope()'s own WHY comment for what each basis value means.
  basis: 'common-tag' | 'module-set' | 'empty-report';
}

// WHY this function exists, and why it DERIVES a category rather than
// reading one supplied by whatever CI system produced the run (2026-09-09
// — fixes the "Suite Drift Detected" false alarm on a clean dev run, and
// the identically-rooted "+449 passed" meaningless delta line; see
// RunHistoryRecord.scope's own WHY comment for the full incident and
// evidence): a design where every workflow/Jenkinsfile explicitly declares
// its own scope string would fail the moment a new branch, a new
// selective-module sandbox target, or a changed tag convention shows up
// without a human remembering to register it there — exactly the kind of
// narrow, enumeration-based fix that already failed once for this same
// bug class (the 2026-09-03 fix only covered `sandbox:reset` runs sharing
// dev's exact commit SHA, leaving every other branch on the old, unscoped
// comparison — which is why this resurfaced today). Deriving the category
// from what a run's own results ACTUALLY contain means a brand-new branch,
// a brand-new module, or sandbox's ever-changing selective target all
// classify correctly with ZERO configuration, forever — the same
// self-updating property `modules` (per-run module stats) and this repo's
// own tag-based test selection already have.
//
// Two real derivation paths, tried in order, plus one degenerate case:
//  1. 'common-tag' — if every single executed test's title shares EXACTLY
//     ONE `@tag` in common (extracted via a generic `/@[A-Za-z]\w*/g` scan
//     — deliberately NOT a hardcoded list of this repo's known tag names,
//     so a future 4th tagging convention is picked up automatically with
//     no code change), that tag IS the scope (e.g. "smoke", "regression",
//     "prodSafe"). This is what a `--grep @X` run produces by
//     construction, on any branch, on any CI system (GitHub Actions or
//     Jenkins) — no per-pipeline wiring needed to get this right.
//  2. 'module-set' — used whenever no single common tag exists, which
//     happens both for a genuine full-suite run (mixes @smoke-only,
//     @regression-only, @prodSafe-only tests — no tag is common to ALL of
//     them, so this path correctly catches "no filter was applied" without
//     ever comparing against a hardcoded total test count) and for a
//     selective multi-module run with mixed tags (sandbox's own
//     detect-tests.sh target). Derived as the sorted, deduplicated
//     `${type}:${name}` list of every module that actually contributed at
//     least one test — reusing the SAME module stats every report already
//     builds, nothing new to compute. This is also what makes healthy
//     suite growth a non-event: a full-suite run's module-set is "every
//     module that exists today," so the day a brand-new module ships, that
//     run's module-set genuinely differs from every prior run's — it
//     correctly finds no comparable prior record (an honest "not
//     comparable yet," never a false alarm) until two runs exist under the
//     new, larger set. Adding more TESTS to an existing module never
//     changes that module's presence in the set, so ordinary growth within
//     existing modules never breaks a match either.
//  3. 'empty-report' — the one degenerate case (0 tests executed) — never
//     crashes, returns an explicit, unmistakable scope string that can
//     never coincidentally collide with a real derived one, so it degrades
//     to "no comparable prior run" rather than matching something it
//     shouldn't.
//
// Deliberately NOT based on the raw `--grep` string or detect-tests.sh's
// raw file-path target verbatim (see RunHistoryRecord.scope's own WHY
// comment) — those fragment into near-uniqueness (a file-path target like
// "tests/ui/leads/ tests/rbac/leads.rbac.spec.ts" is only one of dozens of
// possible shapes) and would almost never repeat identically.
export function deriveTestScope(
  rawTitles: string[],
  modules: Array<{ name: string; type: string; total: number }>
): DerivedTestScope {
  if (rawTitles.length === 0) {
    return { scope: 'empty-report', basis: 'empty-report' };
  }
  const TAG_PATTERN = /@[A-Za-z][A-Za-z0-9]*/g;
  const tagSets = rawTitles.map((title) => new Set(title.match(TAG_PATTERN) ?? []));
  const firstTagSet = tagSets[0] ?? new Set<string>();
  const commonTags = [...firstTagSet].filter((tag) => tagSets.every((set) => set.has(tag)));
  if (commonTags.length === 1) {
    return { scope: commonTags[0].slice(1), basis: 'common-tag' };
  }
  // WHY `.total > 0`, not just "every module in the array": ReportParser
  // only ever adds a module to the map when a test from it was actually
  // seen, so this filter is currently always a no-op — kept explicit
  // anyway as a defensive guarantee against a future ReportParser change
  // that pre-populates the module list, which would otherwise silently
  // widen this run's derived scope to include modules it never touched.
  const moduleSet = [
    ...new Set(modules.filter((m) => m.total > 0).map((m) => `${m.type}:${m.name}`)),
  ].sort();
  return { scope: `modules:${moduleSet.join(',')}`, basis: 'module-set' };
}

export interface RunHistoryRecord {
  timestamp: string; // ISO 8601
  env: string;
  branch: string;
  buildNumber: string;
  runSource: 'local' | 'github-actions' | 'jenkins';
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  duration: number;
  // WHY: titles only, not full TestResult objects — this ledger exists to answer
  // "has this test been flaky before," not to duplicate the full JSON report.
  // Keeping records small is what makes the record cap stay in the low-hundreds-
  // of-KB range (see MAX_RECORDS_PER_ENV's WHY for the real, measured numbers).
  flakyTestTitles: string[];
  // WHY: added 2026-07-14 — mirrors flakyTestTitles exactly. Without this,
  // "has this test failed before (not just flaked)" was structurally
  // impossible to answer — only flaky tests were ever persisted per-title.
  failedTestTitles: string[];
  // WHY: added 2026-07-14 — top-20 (not top-5; top-5 is the email's own
  // display limit) slow-test durations, needed for computeSlowTestTrend()'s
  // "was this test in a recent slow list, and is it getting slower" signal.
  // Top-20 was chosen over "all tests" as a cost/value tradeoff — see the
  // real size comparison in MAX_RECORDS_PER_ENV's WHY comment: storing every
  // test's duration every run cost ~13x a single run's record size for a
  // feature that only ever needs the tests that are actually slow.
  slowestTests: Array<{ title: string; duration: number }>;
  modules: ModuleHistoryStats[];
  // WHY gitCommit + isDevEquivalentRun added 2026-09-03 (fixes a real false
  // "Suite Drift Detected" alarm — see docs/known-issues/reporting-and-notifications.md): a
  // `sandbox:reset` run (scripts/reset-sandbox.sh does `git reset --hard
  // origin/dev` then force-pushes) always has a commit BYTE-IDENTICAL to
  // dev's own HEAD — a hard reset moves the branch pointer to the same
  // commit object, it never creates a new one. `isDevEquivalentRun` is
  // computed once, at record-build time, by comparing this run's own
  // `gitCommit` against dev's HEAD SHA at that moment (see
  // scripts/syncHistory.ts's `detectDevEquivalentRun()`) — persisted here so
  // a FUTURE dev-equivalent run can find the most recent PAST one and
  // compare suite size against that genuine baseline, not "whatever ran
  // last" (which is frequently an unrelated, larger feature-branch run in
  // the same env-keyed history file). gitCommit itself was already computed
  // at notify-time (notify.ts's resolveNotificationInput(), used for
  // resolveKnownIssuesUrl()) but never persisted into history before this.
  gitCommit: string;
  isDevEquivalentRun: boolean;
  // WHY optional, added 2026-09-04 (dynamic CI duration-estimate feature —
  // see docs/known-issues/ci-pipelines.md for the full design): no
  // existing record has this populated, and it must stay optional forever
  // for backward compatibility — parseHistory()/serializeHistory() and every
  // existing consumer (computeDelta, computeModuleTrend, EmailTemplate.ts,
  // etc.) already tolerate unknown fields being absent, confirmed by
  // reading each one rather than assumed. The real per-run `--workers=N`
  // value, threaded through from the workflow/Jenkinsfile that produced
  // this run (see syncHistory.ts's buildCurrentRecord()) — required for
  // computeDurationEstimate() below to only ever average runs under the
  // SAME concurrency configuration. A useful, deliberate side effect: right
  // after this field is introduced, every historical record lacks it, so
  // computeDurationEstimate() correctly reports "insufficient history" for
  // every branch until enough new-schema runs accumulate — the same safe
  // behavior a real worker-count change (like stage.yml's 2→1 mitigation)
  // needs, for free, with no special-casing.
  workers?: number;
  // WHY optional, added 2026-09-09 (fixes the "Suite Drift Detected" false
  // alarm on a clean dev run, and the identically-rooted "+449 passed"
  // meaningless delta line — same underlying bug, one fix): computeDelta()/
  // computeSuiteDrift() previously compared a run against "whatever ran
  // immediately before it in this env-keyed history file" with no filter
  // beyond that — and `history/${env}.jsonl` is keyed by the app ENVIRONMENT
  // (qa/staging/prod), not by branch, because dev.yml/qa.yml both set
  // `ENV: qa` (dev's tests genuinely target the QA app). Confirmed live via
  // the real ci/reporting-history branch: dev's own 33-test @smoke runs and
  // qa's own 499-test @regression runs interleave in the SAME history/
  // qa.jsonl file. A dev run's "previous run" was frequently a qa run (or
  // vice versa) — comparing 33 against 499 always looks like either a
  // catastrophic drop or a meaningless +466 jump, regardless of whether
  // anything actually changed. `scope` is a NORMALIZED category — either a
  // bare tag name (e.g. 'smoke', 'regression', 'prodSafe') or
  // 'modules:<type:name>,<type:name>,...' — computed by `deriveTestScope()`
  // (below) from what the run's own results actually contain: the real
  // tags present on every executed test's title, and which modules
  // actually contributed tests. See that function's own WHY comment for
  // the full derivation and why this is computed, not configured per
  // workflow/Jenkinsfile — a per-pipeline declaration would need a human to
  // register every new branch/target by hand, exactly the class of narrow
  // fix that already failed once for this same bug (2026-09-03 only
  // covered `sandbox:reset` runs specifically). Never the raw --grep
  // string or detect-tests.sh's raw file-path target verbatim — a raw path
  // target would almost never repeat identically (sandbox.yml's own
  // selective scoping means "tests/ui/leads/ tests/rbac/leads.rbac.spec.ts"
  // is only one of many possible shapes) and would fragment comparisons
  // into uselessness. Optional for the identical backward-compatibility
  // reason as `workers`: every
  // existing record lacks it, so `r.scope === current.scope` correctly
  // never matches an old record (undefined !== a real string), degrading
  // safely to "no comparable prior run found" — never an alarm, never an
  // error — until enough new-schema runs accumulate per branch+scope.
  scope?: string;
  // WHY (2026-10-08, sandbox build #189): set when fewer shard reports than
  // expected were merged (jobs cancelled/crashed — run 37669596623 merged 4 of
  // 6). Such a record understates the run, so it must never be a "previous
  // run", count toward recurring failures, feed trends/drift or the duration
  // estimate. Optional: every existing record lacks it (= treated as complete).
  // An already-written partial record can be marked by hand by adding this
  // field to its JSON line.
  incomplete?: { expected: number; reported: number };
  // WHY (sharded Jenkins main): set from the CI_LANES env var (e.g.
  // "core=2,ff=2") by a sharded Jenkins run only. Such a run's wall-clock
  // `duration` is the sharded total, not comparable to an unsharded run at the
  // same branch and `workers`, so computeDurationEstimate() skips any record
  // that carries it. Optional: every existing record lacks it (= unsharded).
  lanes?: string;
  // WHY (ADR 0015): set only when the rerun shard ran for this build (see `afterRerun` below for which counts `passed`/
  // `failed`/`flaky` hold). A test that passed only on the rerun has its title in flakyTestTitles (and in
  // recoveredOnRerunTitles when it had failed every first attempt), never in failedTestTitles. Optional: every older
  // record lacks them (= no rerun) and every reader ignores them.
  rerun?: { candidates: number; recovered: number; stillFailing: number; ranOnlyOnRerun?: number };
  // The FINAL result (ADR 0015, second amendment 2026-11-24): every test that ultimately passed (clean, after an in-job retry or
  // on the rerun) is passed, flaky is 0, the same as the email's "Final result" column. `passed`/`failed`/`flaky`/`skipped` and the
  // per-module counts of a record are the FIRST-RUN counts; records written before 2026-11-24 stored after-rerun counts there (a
  // recovered test counted flaky) and have no `afterRerun`; those of the first amendment day hold passed 934 style counts.
  afterRerun?: { passed: number; failed: number; flaky: number };
  firstRunFailed?: number;
  firstRunFlaky?: number;
  recoveredOnRerunTitles?: string[];
}

export interface RunDelta {
  previousRun: RunHistoryRecord | null;
  totalDelta: number;
  passedDelta: number;
  failedDelta: number;
  flakyDelta: number;
  durationDeltaMs: number;
}

// WHY: Originally estimated at "~40-60KB per env file" — that estimate was
// confirmed WRONG during the 2026-07-14 design review, before any of the
// schema growth below was added. Real measurement using this suite's actual
// 263 test titles (avg 87 chars) and its actual 16 module/type combinations:
// the CURRENT (pre-2026-07-14) schema alone is already ~196KB/100 records on
// a typical run (10 flaky titles) and ~439KB/100 records on a bad run (40
// flaky titles) — the growth was already outpacing the original estimate as
// the suite grew, and nobody had revisited the comment. The schema extension
// below (failedTestTitles + top-20 slowestTests + real per-module duration)
// was measured and approved at ~448KB/100 records typical, ~975KB worst-case,
// per environment — roughly 2.3x the current size, ~1.35MB across all 3 env
// files (qa/staging/prod) at the full 100-record cap. This was an explicit,
// informed tradeoff, not a default — see the reporting-overhaul design
// history for the full numbers. Git's own zlib compression on this highly
// repetitive JSONL text will keep the REAL on-disk/network cost meaningfully
// below these raw-byte figures; the numbers above are a conservative ceiling,
// not the actual branch-size outcome.
export const MAX_RECORDS_PER_ENV = 100;

// WHY: bumped from 5 to 10 (2026-07-14) — "flaky/failed in N of the last 5
// runs" wasn't deep enough a signal; the user specifically wanted "4 of the
// last 10" style depth. No schema change was needed for this — the ledger
// already stores up to MAX_RECORDS_PER_ENV runs; only the lookback WINDOW
// used when computing recurring issues needed to grow. Kept as an overridable
// default (not hardcoded into the function bodies) so a caller can widen/
// narrow the window without a code change.
export const RECURRING_FLAKY_LOOKBACK = 10;
export const RECURRING_FLAKY_THRESHOLD = 2;

/**
 * Parses a JSONL history file's content into records, skipping any line that
 * fails to parse (a partially-written line from a crashed previous append
 * should not take down every future run).
 */
export function parseHistory(jsonl: string): RunHistoryRecord[] {
  if (!jsonl.trim()) return [];
  const records: RunHistoryRecord[] = [];
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // WHY: skip, don't throw — a single corrupt line must not lose the rest
      // of the ledger.
    }
  }
  return records;
}

export function serializeHistory(records: RunHistoryRecord[]): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/**
 * Appends a new record and prunes to MAX_RECORDS_PER_ENV, oldest first. The
 * caller is responsible for ensuring `existingJsonl` is scoped to a single
 * environment (one file per env, per the storage-strategy decision) — this
 * function does not itself filter by record.env.
 */
export function appendAndPrune(existingJsonl: string, record: RunHistoryRecord): string {
  // WHY an existing record of the same build is replaced, not kept (2026-10-06):
  // a manual re-run of failed jobs re-runs history:sync under the same
  // buildNumber — see comparableHistory()'s WHY comment. The newest attempt
  // supersedes the earlier ones, so history holds one record per build.
  const key = buildKey(record);
  const records = parseHistory(existingJsonl).filter((r) => key === null || buildKey(r) !== key);
  records.push(record);
  const pruned = records.slice(-MAX_RECORDS_PER_ENV);
  return serializeHistory(pruned);
}

// ===================== Comparable history (2026-10-06) =====================

// WHY one shared filter for every history-derived signal: computeDelta() and
// computeModuleStabilityTrend() already compared only same-branch/same-scope
// runs, but computeRecurringFlaky()/computeRecurringFailures()/
// computeModuleTrend() read the raw env-keyed history, in which `dev` @smoke
// runs and `sandbox`/`qa` @regression runs interleave, so a failure in 3 of
// the "last 10 runs" could be 3 different branches' runs. Sandbox Build #186
// reported 49 recurring failures and 42 recurring flaky from that mixture.
//
// WHY de-duplicated per build: `buildNumber` is GITHUB_RUN_NUMBER, which a
// manual "re-run failed jobs" does NOT change, and every re-run re-executes
// merge-and-report and so appends another record. Confirmed in the real
// ci/reporting-history data: staging has sandbox #154, stage #197 and
// sandbox #171 each recorded twice (and sandbox #186 was re-run to attempt 7).
// Counting every attempt as a separate "run" inflates every recurring count.
// The LATEST record of a build is kept — a re-run's merged report reflects
// the freshest results for the shards it replaced.
// 'local' (and 'unknown') are not unique build ids — separate local runs all
// carry the literal "local" — so they are never collapsed.
export function buildKey(r: RunHistoryRecord): string | null {
  if (!r.buildNumber || r.buildNumber === 'local' || r.buildNumber === 'unknown') return null;
  return `${r.runSource}|${r.branch}|${r.buildNumber}`;
}

export function dedupeByBuild(records: RunHistoryRecord[]): RunHistoryRecord[] {
  const lastIndexByKey = new Map<string, number>();
  records.forEach((r, i) => {
    const key = buildKey(r);
    if (key) lastIndexByKey.set(key, i);
  });
  return records.filter((r, i) => {
    const key = buildKey(r);
    return key === null || lastIndexByKey.get(key) === i;
  });
}

/**
 * History comparable to `current`: same normalized scope on ANY branch (2026-12-09, owner decision after sandbox #268: a sandbox run of the full regression
 * was compared with the last sandbox run, a different selection, so Trend and "New risk" had nothing to say; the last full regression on dev or qa is the
 * right baseline), the
 * current build's own earlier attempts removed (current replaces them), and
 * one record per build. Pre-2026-09-09 records have no `scope` and therefore
 * never match — the same designed, honest degrade computeDelta() has.
 */
export function comparableHistory(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord
): RunHistoryRecord[] {
  const currentKey = buildKey(current);
  // WHY incomplete records are dropped AFTER dedupe: if the latest attempt of
  // a build is partial, that build contributes nothing (an older complete
  // attempt must not resurface in its place).
  return dedupeByBuild(
    historyBeforeAppend.filter(
      (r) =>
        r.scope === current.scope &&
        (currentKey === null || buildKey(r) !== currentKey)
    )
  ).filter((r) => !r.incomplete);
}

/**
 * Delta against the most recent prior record with the SAME branch AND the
 * same normalized scope (before the current run was appended) — not simply
 * "whatever ran immediately before this one," which was the root cause of
 * both a false "Suite Drift Detected" alarm on a clean dev run and a
 * meaningless "+449 passed" delta line: `history/${env}.jsonl` is keyed by
 * app environment, not branch, so dev's 33-test @smoke runs and qa's
 * 499-test @regression runs (for example) interleave in the same file — see
 * RunHistoryRecord.scope's own WHY comment for the full evidence. Returns
 * previousRun: null both on the very first run for an environment AND when
 * no record with a matching scope exists yet (including every
 * pre-2026-09-09 record, which lacks `scope` entirely and can therefore
 * never match) — callers must render "no prior run to compare" in either
 * case, not a misleading "+N from 0."
 */
export function computeDelta(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord
): RunDelta {
  const previousRun = comparableHistory(historyBeforeAppend, current).slice(-1)[0] ?? null;
  if (!previousRun) {
    return {
      previousRun: null,
      totalDelta: 0,
      passedDelta: 0,
      failedDelta: 0,
      flakyDelta: 0,
      durationDeltaMs: 0,
    };
  }
  return {
    previousRun,
    totalDelta: current.total - previousRun.total,
    passedDelta: current.passed - previousRun.passed,
    failedDelta: current.failed - previousRun.failed,
    flakyDelta: current.flaky - previousRun.flaky,
    durationDeltaMs: current.duration - previousRun.duration,
  };
}

export interface RecurringIssue {
  title: string;
  countInLastNRuns: number;
  ofLastNRuns: number;
}

// WHY: shared implementation for both computeRecurringFlaky and
// computeRecurringFailures (added 2026-07-14) — the two are identical except
// for which per-run title list they read, so one generic function avoids
// duplicating the counting/threshold/sort logic twice.
function computeRecurringByField(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord,
  field: 'flakyTestTitles' | 'failedTestTitles',
  lookback: number,
  threshold: number
): RecurringIssue[] {
  const recentRuns = [...comparableHistory(historyBeforeAppend, current).slice(-(lookback - 1)), current];
  const counts = new Map<string, number>();
  for (const run of recentRuns) {
    for (const title of run[field] || []) {
      counts.set(title, (counts.get(title) || 0) + 1);
    }
  }
  const result: RecurringIssue[] = [];
  for (const [title, count] of counts.entries()) {
    if (count > threshold) {
      result.push({ title, countInLastNRuns: count, ofLastNRuns: recentRuns.length });
    }
  }
  // WHY: most-frequently-recurring first — that's the one most worth acting on.
  return result.sort((a, b) => b.countInLastNRuns - a.countInLastNRuns);
}

/**
 * Flags tests that have been flaky in more than `threshold` of the last
 * `lookback` runs (including the current one), for a given environment.
 * Deliberately returns just titles + counts — not a full history dashboard
 * per test, per the standing instruction to keep this signal-dense.
 */
export function computeRecurringFlaky(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord,
  lookback: number = RECURRING_FLAKY_LOOKBACK,
  threshold: number = RECURRING_FLAKY_THRESHOLD
): RecurringIssue[] {
  return computeRecurringByField(
    historyBeforeAppend,
    current,
    'flakyTestTitles',
    lookback,
    threshold
  );
}

// WHY: added 2026-07-14 — mirrors computeRecurringFlaky exactly, but for
// FAILED tests specifically. Answers "this test has failed in N of the last
// M runs" — a genuinely different question from flakiness (a test that fails
// every single run is not flaky, it's just broken, and recurring-flaky alone
// would never surface it since it never passes-on-retry).
export function computeRecurringFailures(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord,
  lookback: number = RECURRING_FLAKY_LOOKBACK,
  threshold: number = RECURRING_FLAKY_THRESHOLD
): RecurringIssue[] {
  return computeRecurringByField(
    historyBeforeAppend,
    current,
    'failedTestTitles',
    lookback,
    threshold
  );
}

export interface ModuleTrend {
  name: string;
  type: string;
  direction: 'improving' | 'worsening' | 'stable';
  failedDelta: number;
  flakyDelta: number;
  durationDeltaMs: number;
}

/**
 * Per-module trend vs. the single most recent prior run (same granularity as
 * computeDelta — this is not a deep multi-run lookback, it's "did this module
 * get better or worse since last time"). Modules with no match in the prior
 * run (new module, or a module that had zero tests last run) are skipped
 * entirely rather than defaulted to a fake baseline — "no trend data yet" is
 * the honest answer, not "stable."
 */
export function computeModuleTrend(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord
): ModuleTrend[] {
  const previousRun = comparableHistory(historyBeforeAppend, current).slice(-1)[0] ?? null;
  if (!previousRun) return [];
  const prevByKey = new Map(previousRun.modules.map((m) => [`${m.type}:${m.name}`, m]));
  const trends: ModuleTrend[] = [];
  for (const m of current.modules) {
    const prev = prevByKey.get(`${m.type}:${m.name}`);
    if (!prev) continue;
    const failedDelta = m.failed - prev.failed;
    const flakyDelta = m.flaky - prev.flaky;
    const durationDeltaMs = m.duration - prev.duration;
    const direction: ModuleTrend['direction'] =
      failedDelta > 0 || flakyDelta > 0
        ? 'worsening'
        : failedDelta < 0 || flakyDelta < 0
          ? 'improving'
          : 'stable';
    trends.push({ name: m.name, type: m.type, direction, failedDelta, flakyDelta, durationDeltaMs });
  }
  return trends;
}

export interface SlowTestTrend {
  title: string;
  duration: number;
  previousDuration: number | null;
  diffMs: number | null;
  regression: boolean;
  /** How much slower this whole run was than the compared runs (median of the ratios of every slow test seen in both); 1 = same speed. */
  runFactor?: number;
}

// WHY a regression is judged against the run's own speed (2026-11-25, build #239: "13 tests with a performance regression" while every one of the
// 20 slowest tests was 20-54% slower than its last appearance and the whole run was ~19% slower, 175 min against 147): a runner or a load change
// (the move into a container, more workers, a busy staging) slows every test at once, and that is not 13 regressions. A test is a regression only
// when it is slower than its last appearance by more than the run as a whole (ratio above runFactor x 1.2) AND by at least a minute (a 20% rise
// on a 40 s test is jitter), and only against an appearance in the last SLOW_TEST_COMPARE_RUNS runs (older durations belong to another setup).
export const SLOW_TEST_REGRESSION_THRESHOLD = 0.2;
export const SLOW_TEST_REGRESSION_MIN_DIFF_MS = 60_000;
export const SLOW_TEST_COMPARE_RUNS = 5;
const SLOW_TEST_MIN_FOR_RUN_FACTOR = 5;

/**
 * For each of the current run's slow tests, finds the most recent prior run (within the last SLOW_TEST_COMPARE_RUNS) in which that same test also
 * appeared in the slow-test list and compares durations. A test with no such appearance gets previousDuration: null, a "no history yet" state,
 * not an error, and must render as such rather than a false 0/0 comparison.
 */
export function computeSlowTestTrend(
  historyBeforeAppend: RunHistoryRecord[],
  currentSlowest: Array<{ title: string; duration: number }>
): SlowTestTrend[] {
  const window = historyBeforeAppend.slice(-SLOW_TEST_COMPARE_RUNS);
  const previousOf = (title: string): number | null => {
    for (let i = window.length - 1; i >= 0; i--) {
      const match = window[i].slowestTests?.find((s) => s.title === title);
      if (match) return match.duration;
    }
    return null;
  };
  const ratios = currentSlowest
    .map((t) => ({ prev: previousOf(t.title), t }))
    .filter((x): x is { prev: number; t: { title: string; duration: number } } => x.prev !== null && x.prev > 0)
    .map((x) => x.t.duration / x.prev)
    .sort((a, b) => a - b);
  const runFactor = ratios.length >= SLOW_TEST_MIN_FOR_RUN_FACTOR ? ratios[Math.floor(ratios.length / 2)] : 1;
  return currentSlowest.map((t) => {
    const previousDuration = previousOf(t.title);
    if (previousDuration === null) {
      return { title: t.title, duration: t.duration, previousDuration: null, diffMs: null, regression: false, runFactor };
    }
    const diffMs = t.duration - previousDuration;
    const regression =
      previousDuration > 0 &&
      diffMs >= SLOW_TEST_REGRESSION_MIN_DIFF_MS &&
      t.duration / previousDuration > Math.max(runFactor, 1) * (1 + SLOW_TEST_REGRESSION_THRESHOLD);
    return { title: t.title, duration: t.duration, previousDuration, diffMs, regression, runFactor };
  });
}

export interface SuiteDrift {
  occurred: boolean;
  decreaseBy: number;
  // WHY added 2026-09-03 (fixes a real false-alarm, see
  // docs/known-issues/reporting-and-notifications.md): tells the email WHICH comparison actually
  // produced this verdict, so it can render an honest, specific note
  // instead of a one-size-fits-all message.
  // - 'previous-run': the original, unqualified comparison — whatever ran
  //   immediately before this one in the same env-keyed history file,
  //   regardless of branch/commit. Unchanged default behavior.
  // - 'previous-reset-run': this run's commit matched dev's HEAD (a
  //   sandbox:reset run) AND a prior dev-equivalent run exists in history —
  //   compared against THAT run's count instead, a genuine baseline-vs-
  //   baseline comparison that still catches a real regression across
  //   resets.
  // - 'no-reset-baseline-yet': this run's commit matched dev's HEAD but no
  //   prior dev-equivalent run exists yet to compare against — occurred is
  //   always false here by construction; never an alarm, but the email
  //   still says so explicitly rather than rendering identically to "no
  //   drift found" (same "silence is ambiguous" concern already fixed once
  //   for Module Analytics' own trend glyph — see that code's own comment).
  basis: 'previous-run' | 'previous-reset-run' | 'no-reset-baseline-yet';
  // Present only when basis === 'previous-reset-run' — lets the email cite
  // exactly which prior run was used as the baseline.
  baselineBuildNumber?: string;
  baselineTotal?: number;
}

/**
 * Flags ANY decrease in total test count vs. the previous run — no percentage
 * floor. WHY: a dropped test is never an "acceptable cost" the way a small
 * pass-rate wobble is; it's frequently a silently-broken test file, an
 * accidentally-skipped describe block, or deleted tests rather than genuine
 * improvement. The cost of a false positive here (someone deliberately
 * removed 2 obsolete tests) is one visible "confirm this was intentional"
 * line; the cost of a false negative (a broken file silently drops 40 tests)
 * is much worse. Increases are never flagged as drift — this suite grows
 * constantly as normal development, and that growth deserves a neutral note,
 * not an alarm.
 *
 * WHY this is no longer the only entry point (2026-09-03): kept exactly as
 * it was — still used as-is by computeSuiteDrift() below for the normal
 * (non-dev-equivalent) case — but callers computing the email's actual
 * suiteDrift signal should call computeSuiteDrift() instead, which adds the
 * dev-equivalent-run branch on top without changing this function's own
 * behavior or its other caller's (none currently) expectations.
 */
export function detectSuiteDrift(delta: RunDelta): SuiteDrift {
  const occurred = delta.previousRun !== null && delta.totalDelta < 0;
  return { occurred, decreaseBy: occurred ? Math.abs(delta.totalDelta) : 0, basis: 'previous-run' };
}

/**
 * The real entry point for the email's suite-drift signal (2026-09-03) — see
 * SuiteDrift's own WHY comment for the full false-alarm history this fixes.
 * Delegates to the original detectSuiteDrift()/computeDelta() unchanged for
 * a normal run; only a confirmed dev-equivalent run (current.isDevEquivalentRun)
 * takes the new path, comparing against the most recent PRIOR dev-equivalent
 * run in history instead of whatever ran last, regardless of branch.
 */
export function computeSuiteDrift(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord
): SuiteDrift {
  if (!current.isDevEquivalentRun) {
    return detectSuiteDrift(computeDelta(historyBeforeAppend, current));
  }
  // WHY `r.scope === current.scope` added here too (2026-09-09): a
  // sandbox:reset run still goes through sandbox.yml's own selective
  // detect-tests.sh scoping like any other sandbox run, so two reset runs
  // are not automatically comparable to each other either — a reset run
  // scoped to Leads only should never be compared against an earlier
  // reset run that happened to run the full suite. Same backward-
  // compatible degrade as computeDelta() above: an old record lacking
  // `scope` simply never matches, falling through to the
  // 'no-reset-baseline-yet' branch below.
  const lastReset = [...historyBeforeAppend]
    .reverse()
    .find((r) => r.isDevEquivalentRun && r.scope === current.scope);
  if (!lastReset) {
    return { occurred: false, decreaseBy: 0, basis: 'no-reset-baseline-yet' };
  }
  const decreaseBy = lastReset.total - current.total;
  return {
    occurred: decreaseBy > 0,
    decreaseBy: Math.max(decreaseBy, 0),
    basis: 'previous-reset-run',
    baselineBuildNumber: lastReset.buildNumber,
    baselineTotal: lastReset.total,
  };
}

export interface ModuleStabilityTrend {
  name: string;
  type: string;
  runsConsidered: number;
  totalTests: number;
  totalFailed: number;
  totalFlaky: number;
  // WHY percentages, not raw counts alone: lets a reader compare a
  // low-volume module (3 tests, 1 failure) against a high-volume one (100
  // tests, 5 failures) on the same scale — the raw counts alone would make
  // the low-volume module look trivial despite a 33% fail rate.
  failRate: number;
  flakyRate: number;
  direction: 'improving' | 'worsening' | 'stable' | 'insufficient-data';
}

// WHY a fixed +/-5-percentage-point margin, a named starting heuristic
// (2026-09-29) — mirrors this file's own established precedent
// (SLOW_TEST_REGRESSION_THRESHOLD): a bare inequality between two halves'
// rates would flag "worsening"/"improving" on noise as small as one extra
// flaky test in a low-volume module. Revisit once real accumulated history
// shows this margin is too tight or too loose — not statistically derived.
export const MODULE_STABILITY_TREND_MARGIN_POINTS = 5;

// WHY >= 4 runs required to compute a direction, not attempted on fewer
// (2026-09-29): splitting fewer than 4 runs in half would compare 1-vs-1 or
// 1-vs-2 runs — a single run's outcome is not a rate, and comparing it
// against another single run is not a trend, it's noise dressed up as one.
const MODULE_STABILITY_MIN_RUNS_FOR_DIRECTION = 4;

// WHY this function exists, and why it's a NEW function rather than
// extending computeModuleTrend() above (2026-09-29, Phase 3 reporting
// enhancement item 5 — explicitly asked to check for reuse first): checked,
// and computeModuleTrend() answers a genuinely different question — "did
// this module get better or worse since the SINGLE most recent run" (one
// comparison point). This answers "is this module TRENDING toward
// instability over the last N runs" (a rate over a window, split into an
// older half vs. a newer half so a flat blended average can't hide a module
// that was rock-solid and just started degrading — see
// MODULE_STABILITY_TREND_MARGIN_POINTS' own WHY comment). Genuinely reuses
// existing mechanisms rather than building parallel ones: `historyBeforeAppend`
// + `current` is the same input shape every other compute* function in this
// file takes, RECURRING_FLAKY_LOOKBACK is the same default window
// computeRecurringFlaky()/computeRecurringFailures() already use, and
// RunHistoryRecord.modules[] (ModuleHistoryStats) is data every run's record
// already stores today — zero new capture needed, per the original design
// note.
//
// WHY scope-aware (branch + normalized scope) from the START, not retrofitted
// later (2026-09-29): computeDelta()/computeSuiteDrift() were fixed
// 2026-09-09 to stop comparing across mismatched branch/scope (the "Suite
// Drift Detected" false-alarm on a clean dev run — dev's @smoke runs and
// qa's @regression runs interleave in the same env-keyed history file).
// computeRecurringFlaky()/computeRecurringFailures()/computeModuleTrend()
// had this exact gap until 2026-10-06, when all of them were moved onto the
// shared comparableHistory() filter (same scope on any branch, one record per
// build) used here — a module's stability signal is exactly as vulnerable to
// cross-branch/cross-scope contamination as the whole-run delta was.
export function computeModuleStabilityTrend(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord,
  lookback: number = RECURRING_FLAKY_LOOKBACK
): ModuleStabilityTrend[] {
  const matchingHistory = comparableHistory(historyBeforeAppend, current);
  const recentRuns = [...matchingHistory.slice(-(lookback - 1)), current];

  const moduleKeys = new Set<string>();
  for (const run of recentRuns) {
    for (const m of run.modules) {
      if (m.total > 0) moduleKeys.add(`${m.type}:${m.name}`);
    }
  }

  const trends: ModuleStabilityTrend[] = [];
  for (const key of moduleKeys) {
    const [type, name] = key.split(':');
    const perRun: ModuleHistoryStats[] = [];
    for (const run of recentRuns) {
      const m = run.modules.find((mod) => `${mod.type}:${mod.name}` === key);
      if (m && m.total > 0) perRun.push(m);
    }
    if (perRun.length === 0) continue;

    const totalTests = perRun.reduce((sum, m) => sum + m.total, 0);
    const totalFailed = perRun.reduce((sum, m) => sum + m.failed, 0);
    const totalFlaky = perRun.reduce((sum, m) => sum + m.flaky, 0);
    const failRate = totalTests > 0 ? Math.round((totalFailed / totalTests) * 100) : 0;
    const flakyRate = totalTests > 0 ? Math.round((totalFlaky / totalTests) * 100) : 0;

    let direction: ModuleStabilityTrend['direction'] = 'insufficient-data';
    if (perRun.length >= MODULE_STABILITY_MIN_RUNS_FOR_DIRECTION) {
      const mid = Math.floor(perRun.length / 2);
      const rateOf = (runs: ModuleHistoryStats[]): number => {
        const t = runs.reduce((s, m) => s + m.total, 0);
        const bad = runs.reduce((s, m) => s + m.failed + m.flaky, 0);
        return t > 0 ? bad / t : 0;
      };
      const olderRate = rateOf(perRun.slice(0, mid));
      const newerRate = rateOf(perRun.slice(mid));
      const diffPoints = (newerRate - olderRate) * 100;
      direction =
        diffPoints > MODULE_STABILITY_TREND_MARGIN_POINTS
          ? 'worsening'
          : diffPoints < -MODULE_STABILITY_TREND_MARGIN_POINTS
            ? 'improving'
            : 'stable';
    }

    trends.push({ name, type, runsConsidered: perRun.length, totalTests, totalFailed, totalFlaky, failRate, flakyRate, direction });
  }

  // WHY worst-first (failRate + flakyRate descending): the module most worth
  // a reader's attention first, mirroring computeRecurringByField()'s own
  // "most-frequently-recurring first" ordering precedent.
  return trends.sort((a, b) => b.failRate + b.flakyRate - (a.failRate + a.flakyRate));
}

export interface PassRatePoint {
  buildNumber: string;
  passRate: number;
  timestamp: string;
}

/**
 * "Passed first time" as one decimal, rounded to the nearest: a run with any test that did not pass first time (flaky,
 * failed, skipped, not run) can never read 100% (2026-11-19, sandbox build #227: 938 of 941 = 99.68% showed "100%" with
 * flaky tests because the figure was rounded to a whole number; it now reads 99.7%). Capped at 99.9 below 100%.
 * Shared by the email tile, its delta and the trend series.
 */
export function passRatePercent(passed: number, total: number): number {
  if (total <= 0) return 0;
  if (passed >= total) return 100;
  return Math.min(99.9, Math.round((passed / total) * 1000) / 10);
}

/**
 * Last-n (default 10) pass-rate points, oldest first, including the current
 * run — for the email's pass-rate sparkline. Reuses fields every
 * RunHistoryRecord already stores (passed/total); no new per-record data was
 * needed for this feature.
 */
export function buildPassRateSeries(
  historyBeforeAppend: RunHistoryRecord[],
  current: RunHistoryRecord,
  n = 10
): PassRatePoint[] {
  const toPoint = (r: RunHistoryRecord): PassRatePoint => ({
    buildNumber: r.buildNumber,
    passRate: passRatePercent(r.passed, r.total),
    timestamp: r.timestamp,
  });
  // WHY de-duplicated per build (2026-10-06): a re-run of a build's failed
  // jobs appends a second record under the same build number — see
  // comparableHistory()'s WHY comment. Not scope-filtered: this is a
  // deliberately branch-wide pass-rate series.
  const currentKey = buildKey(current);
  // WHY the branch and run-source filter, and the sort (2026-11-24, build #235 listed "#221 ... #227 #231 #214 #235"): the
  // history file is keyed by environment, so it also holds another workflow's runs (#214 was a `stage` run, whose build
  // numbers are that workflow's own counter), and the series used the file's append order. Now only this branch and run
  // source count, oldest first by run start (build number breaks a tie). Still not scope-filtered, as before.
  const byBuildNumber = (a: RunHistoryRecord, b: RunHistoryRecord): number => (Number(a.buildNumber) || 0) - (Number(b.buildNumber) || 0);
  const prior = dedupeByBuild(historyBeforeAppend)
    .filter((r) => r.branch === current.branch && r.runSource === current.runSource)
    .filter((r) => !r.incomplete)
    .filter((r) => currentKey === null || buildKey(r) !== currentKey)
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || byBuildNumber(a, b));
  return [...prior.slice(-(n - 1)), current].map(toPoint);
}

export interface DurationEstimate {
  available: boolean;
  avgMs?: number;
  minMs?: number;
  maxMs?: number;
  sampleSize: number;
  // WHY present only when available: false — mirrors PassRatePoint/SuiteDrift's
  // own "explicit reason over silent absence" convention elsewhere in this
  // file, so a caller never has to guess why no number was produced.
  reason?: string;
}

// WHY 3, not 1 or 2: a single matching run is not a trustworthy average (it
// IS the number, with zero variance information) — 3 was chosen as the
// smallest sample that can show a real min/max spread, not a statistically
// derived constant. Revisit if real accumulated history ever suggests
// otherwise, matching this file's own precedent for SLOW_TEST_REGRESSION_THRESHOLD's
// "starting heuristic, not derived" framing.
export const DURATION_ESTIMATE_MIN_SAMPLES = 3;
export const DURATION_ESTIMATE_LOOKBACK = 10;

/**
 * Computes a duration estimate from REAL historical runs, scoped to the
 * exact same branch (workflow identity — see syncHistory.ts's own branch-
 * derivation WHY comment) AND the exact same worker count (concurrency
 * configuration) as the caller's current run — never blended across a
 * config change, per this feature's own design requirement. Returns
 * available: false with an honest reason (never a misleading/guessed
 * number) when fewer than `minSamples` matching runs exist in the last
 * `lookback` records for that branch — this is the ONLY thing that makes a
 * worker-count or test-count change (like stage.yml's 2→1 mitigation) safe:
 * the very first runs under a new configuration have zero matching prior
 * history by construction, so this correctly reports "insufficient
 * history" instead of confidently stating a number computed under the OLD
 * configuration.
 */
export function computeDurationEstimate(
  records: RunHistoryRecord[],
  branch: string,
  workers: number,
  minSamples: number = DURATION_ESTIMATE_MIN_SAMPLES,
  lookback: number = DURATION_ESTIMATE_LOOKBACK
): DurationEstimate {
  const matching = records.filter((r) => !r.incomplete && !r.lanes && r.branch === branch && r.workers === workers);
  const recent = matching.slice(-lookback);
  if (recent.length < minSamples) {
    return {
      available: false,
      sampleSize: recent.length,
      reason: `insufficient history for branch="${branch}" at workers=${workers}: ${recent.length}/${minSamples} matching runs found (of ${matching.length} total matching, ${records.length} in file)`,
    };
  }
  const durations = recent.map((r) => r.duration);
  const avgMs = durations.reduce((a, b) => a + b, 0) / durations.length;
  return {
    available: true,
    avgMs,
    minMs: Math.min(...durations),
    maxMs: Math.max(...durations),
    sampleSize: recent.length,
  };
}

/** Everything the email reads from reports/<env>/history-delta.json. */
export interface HistoryDeltaOutput {
  delta: RunDelta | null;
  recurringFlaky: RecurringIssue[];
  recurringFailures: RecurringIssue[];
  moduleTrend: ModuleTrend[];
  moduleStabilityTrend: ModuleStabilityTrend[];
  slowTestTrend: SlowTestTrend[];
  suiteDrift: SuiteDrift | null;
  passRateSeries: PassRatePoint[];
  // Tests flaky in at least 2 of the last 10 comparable runs (the "Flakiest tests" section, item 23); recurringFlaky keeps its stricter
  // threshold because the health score reads it.
  flakiestTests: RecurringIssue[];
}

/**
 * The trend inputs of one run against the history before it (extracted from syncHistory.ts, 2026-11-24, no behaviour
 * change, so the replay of a past build renders through the same calls the pipeline makes).
 */
export function computeHistoryDeltaOutput(historyBeforeAppend: RunHistoryRecord[], current: RunHistoryRecord): HistoryDeltaOutput {
  return {
    delta: computeDelta(historyBeforeAppend, current),
    recurringFlaky: computeRecurringFlaky(historyBeforeAppend, current),
    flakiestTests: computeRecurringFlaky(historyBeforeAppend, current, RECURRING_FLAKY_LOOKBACK, 1),
    recurringFailures: computeRecurringFailures(historyBeforeAppend, current),
    moduleTrend: computeModuleTrend(historyBeforeAppend, current),
    moduleStabilityTrend: computeModuleStabilityTrend(historyBeforeAppend, current),
    slowTestTrend: computeSlowTestTrend(historyBeforeAppend, current.slowestTests),
    suiteDrift: computeSuiteDrift(historyBeforeAppend, current),
    passRateSeries: buildPassRateSeries(historyBeforeAppend, current),
  };
}
