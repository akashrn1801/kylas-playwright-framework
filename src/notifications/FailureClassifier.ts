/**
 * "Suspected cause" labels for failed/flaky tests (2026-10-15). Pure logic: no fs, no network, no clock — the same
 * shape as FailureAnalyzer.ts, so it is verifiable offline (npm run check:failure-labels).
 *
 * A label is a HINT, never a verdict. It never feeds the verdict, health score, counts, dedup key, subject line or
 * the history ledger; EmailTemplate only renders it. The default is 'unclassified'. A label other than 'flaky'
 * needs (1) a match in the tracked signature registry (failureSignatures.json) AND (2) that entry's breadth rule
 * (minimum tests and modules in THIS run), so one failing test on its own never gets a cause.
 *
 * Deliberately NOT used as evidence: MiscError.expectedReason (rbac / background-noise). Code 01503001 is tagged
 * Expected RBAC today yet also occurs with staging search-index lag, so a text rule cannot separate them
 * (listed under ambiguousCodes in the registry and shown only as a note).
 *
 * Deliberately NOT available: a changed-files / commit diff (the merge job checks out with depth 1), so no
 * "this spec changed" evidence exists here. It is left out rather than guessed.
 */
import { TestResult, deriveModuleFromFile } from './ReportParser';
import { MiscError } from '../error-collector/ErrorCollector';
import { KnownIssueMatch } from './KnownIssuesIndex';
import { RecurringIssue } from './RunHistory';
import { ShardCompleteness, isIncompleteRun } from './ShardCompleteness';
import { classifyFailure, normalizeTestTitle } from './FailureAnalyzer';
import { redactSensitiveText } from './redact';

export type SuspectedCause =
  | 'environment-suspected'
  | 'application-bug-suspected'
  | 'test-or-code-suspected'
  // A test.fail() test PASSED: the product bug it documents is fixed, so the marker must go. A fact, not a guess (2026-11-26).
  | 'known-bug-fixed'
  | 'flaky'
  | 'unclassified';

export const SUSPECTED_CAUSES: SuspectedCause[] = [
  'environment-suspected',
  'application-bug-suspected',
  'test-or-code-suspected',
  'known-bug-fixed',
  'flaky',
  'unclassified',
];

// WHY 0.3: the banner claims "one signature dominates". Below ~a third of the failures it would shout about a
// minority; sandbox 38690038228 was roughly half.
export const DOMINANT_SHARE = 0.3;

export interface MiscMatch {
  statusCodes?: number[];
  apiErrorCode?: string;
  urlPattern?: string;
  method?: string;
  // Regex tested against the captured response body, for codes (e.g. 000000) that are too generic on their own.
  bodyPattern?: string;
}

export interface FailureSignature {
  id: string;
  title: string;
  label: Exclude<SuspectedCause, 'flaky' | 'unclassified' | 'test-or-code-suspected'>;
  errorPatterns?: string[];
  // Plain-language description of what each errorPatterns entry detects, same order and length. This is what the
  // evidence line shows, so the email never quotes raw code, stack text or record names.
  errorPatternNotes?: string[];
  misc?: MiscMatch;
  minTests: number;
  minModules: number;
  orKnownIssue?: boolean;
  kiRef: string;
  kiFile: string;
  added: string;
  confirmed: boolean;
  askKylasTeam?: AskKylasTeam;
  why: string;
}

// WHY structured: the observation is a one-off, dated manual probe, not something this run measured. Keeping it apart
// from the question lets the email say so and print the date.
export interface AskKylasTeam {
  question: string;
  observation: string;
  observed: string; // ISO date of the probe
}

export interface AmbiguousCode {
  code: string;
  note: string;
}

export interface SignatureRegistry {
  version: number;
  ambiguousCodes: AmbiguousCode[];
  signatures: FailureSignature[];
}

export const EMPTY_REGISTRY: SignatureRegistry = { version: 1, ambiguousCodes: [], signatures: [] };

export interface CauseAssessment {
  label: SuspectedCause;
  evidence: string[];
  // Set only when a registry entry's breadth rule was satisfied (also for a flaky test whose failing attempt
  // matches one) — the summary and banner count by it.
  signatureId?: string;
  kiRef?: string;
  // Flaky test that passed only on the rerun shard (not on an in-job retry): worded "recovered on rerun".
  recoveredOnRerun?: boolean;
}

export interface FailureCauseInput {
  test: TestResult;
  related: MiscError[];
  knownIssue?: KnownIssueMatch;
}

export interface CauseContext {
  previousRunFailedTitles: string[] | null;
  recurringFailures: RecurringIssue[];
  shardCompleteness?: ShardCompleteness | null;
}

export interface DominantSignature {
  signatureId: string;
  title: string;
  kiRef: string;
  count: number;
  total: number;
  // count = failedCount + retryCount; total = failedTotal + retryTotal. Computed from the assessments, never typed.
  failedCount: number;
  retryCount: number;
  failedTotal: number;
  retryTotal: number;
  // The part of retryCount / retryTotal that recovered on the rerun shard rather than on an in-job retry (ADR 0015).
  rerunCount: number;
  rerunTotal: number;
  confirmed: boolean;
  added: string;
  askKylasTeam?: AskKylasTeam;
}

export interface CauseSummary {
  total: number;
  // total = failedTotal + retryTotal (retryTotal = the flaky count); shown by the summary line and banner.
  failedTotal: number;
  retryTotal: number;
  rerunTotal: number;
  counts: Record<SuspectedCause, number>;
  dominant?: DominantSignature;
  incompleteRun: boolean;
}

/** Validates an already-parsed registry; throws with the offending id so a bad edit fails loudly in the check script. */
export function parseSignatureRegistry(raw: unknown): SignatureRegistry {
  const o = raw as Partial<SignatureRegistry> | null;
  if (!o || typeof o !== 'object' || !Array.isArray(o.signatures) || !Array.isArray(o.ambiguousCodes)) {
    throw new Error('failure signature registry: expected { version, ambiguousCodes[], signatures[] }');
  }
  const labels = new Set(['environment-suspected', 'application-bug-suspected', 'known-bug-fixed']);
  const ids = new Set<string>();
  for (const s of o.signatures) {
    const where = `signature "${String((s as FailureSignature)?.id)}"`;
    if (!s || typeof s.id !== 'string' || !s.id) throw new Error('failure signature registry: entry without id');
    if (ids.has(s.id)) throw new Error(`failure signature registry: duplicate id ${s.id}`);
    ids.add(s.id);
    if (!labels.has(s.label)) throw new Error(`${where}: label must be environment-suspected, application-bug-suspected or known-bug-fixed`);
    if (!(s.errorPatterns?.length || s.misc)) throw new Error(`${where}: needs errorPatterns or misc`);
    for (const p of s.errorPatterns ?? []) new RegExp(p, 'i'); // throws on a bad pattern
    if (s.errorPatterns?.length) {
      const notes = s.errorPatternNotes;
      if (!Array.isArray(notes) || notes.length !== s.errorPatterns.length || notes.some((n) => typeof n !== 'string' || !n.trim())) {
        throw new Error(`${where}: errorPatternNotes must have one non-empty description per errorPatterns entry`);
      }
    }
    if (s.misc?.urlPattern) new RegExp(s.misc.urlPattern, 'i');
    if (s.misc?.bodyPattern) new RegExp(s.misc.bodyPattern, 'i');
    if (!(s.minTests >= 1) || !(s.minModules >= 1)) throw new Error(`${where}: minTests/minModules must be >= 1`);
    for (const f of ['title', 'kiRef', 'kiFile', 'added', 'why'] as const) {
      if (typeof s[f] !== 'string' || !s[f]) throw new Error(`${where}: missing ${f}`);
    }
    if (typeof s.confirmed !== 'boolean') throw new Error(`${where}: confirmed must be boolean`);
    if (s.confirmed && s.label === 'environment-suspected' && !s.askKylasTeam) {
      throw new Error(`${where}: a confirmed environment signature needs askKylasTeam`);
    }
    if (s.askKylasTeam !== undefined) {
      const a = s.askKylasTeam as Partial<AskKylasTeam> | null;
      if (!a || typeof a !== 'object' || !a.question || !a.observation || typeof a.observed !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.observed)) {
        throw new Error(`${where}: askKylasTeam must be { question, observation, observed: YYYY-MM-DD }`);
      }
    }
  }
  return o as SignatureRegistry;
}

function failureText(t: TestResult): string {
  return [t.error ?? '', ...(t.allErrors ?? []), t.errorStack ?? '', t.errorSnippet ?? ''].join('\n');
}

interface SignatureHit {
  how: string;
}

/**
 * A test that failed because two counts disagree ("report shows 7, API shows 6"). A captured HTTP error in the same attempt is only CO-OCCURRING with it: nothing
 * shows that request produced the missing or extra record (sandbox #268: an unrelated HTTP 500 was named as the cause), so a captured response never labels it.
 */
export function isCountMismatch(text: string): boolean {
  return /report shows \d+[^\n]*API shows/i.test(text) || /\bshows \d+ but the API shows\b/i.test(text);
}

function matchSignature(sig: FailureSignature, input: FailureCauseInput): SignatureHit | null {
  const text = failureText(input.test);
  const patterns = sig.errorPatterns ?? [];
  for (let i = 0; i < patterns.length; i++) {
    // WHY the registry note, not the matched text: the matched text is code or a record name from the stack.
    if (new RegExp(patterns[i], 'i').test(text)) return { how: `the error text shows ${sig.errorPatternNotes?.[i] ?? 'a registered pattern'}` };
  }
  const m = sig.misc;
  if (m && !isCountMismatch(text)) {
    const urlRe = m.urlPattern ? new RegExp(m.urlPattern, 'i') : null;
    const bodyRe = m.bodyPattern ? new RegExp(m.bodyPattern, 'i') : null;
    const hit = input.related.find(
      (e) =>
        typeof e.statusCode === 'number' &&
        (!m.statusCodes || m.statusCodes.includes(e.statusCode)) &&
        (m.apiErrorCode === undefined || e.apiErrorCode === m.apiErrorCode) &&
        (!urlRe || (e.url !== undefined && urlRe.test(e.url))) &&
        (!bodyRe || (e.responseBody !== undefined && bodyRe.test(e.responseBody))) &&
        (m.method === undefined || (e.method ?? '').toUpperCase() === m.method.toUpperCase())
    );
    if (hit) {
      // WHY path only: keeps the evidence line short and never repeats a hostname in the email.
      let pathOnly = hit.url ?? '(no url)';
      try {
        pathOnly = new URL(pathOnly).pathname;
      } catch {
        /* not an absolute URL: keep as is */
      }
      const where = `${hit.method ?? 'GET'} ${redactSensitiveText(pathOnly)}`;
      return { how: `a captured response of HTTP ${hit.statusCode}${hit.apiErrorCode ? ` ${hit.apiErrorCode}` : ''} on ${where}` };
    }
  }
  return null;
}

// Breadth of one signature in this run. tests = failedTests + retryTests; the breadth rule uses tests and modules only.
interface Spread {
  tests: number;
  failedTests: number;
  retryTests: number;
  rerunTests: number;
  modules: Set<string>;
}
const newSpread = (): Spread => ({ tests: 0, failedTests: 0, retryTests: 0, rerunTests: 0, modules: new Set<string>() });

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * A test that is unstable but did not end failed: flaky (passed on an in-job retry) or passed on the rerun shard (ADR 0015,
 * amended 2026-11-24: its status is then 'passed'). Failure analysis treats both alike.
 */
export const isFlakyLike = (t: { status: string; passedOnRerun?: boolean }): boolean => t.status === 'flaky' || t.passedOnRerun === true;

/**
 * "N failed outright, M passed on retry, K passed only on the rerun" (a zero part is left out) — the one wording the cards,
 * banner and summary share. `retry` counts ALL flaky tests; `rerun` is the part of them that passed only on the rerun
 * shard, so "passed on retry" is retry - rerun. With rerun = 0 the text is exactly the pre-rerun one.
 */
export function splitText(failed: number, retry: number, rerun = 0): string {
  const parts: string[] = [];
  if (failed > 0) parts.push(`${failed} failed outright`);
  if (retry - rerun > 0) parts.push(`${retry - rerun} passed on retry`);
  if (rerun > 0) parts.push(`${rerun} passed only on the rerun`);
  return parts.join(', ');
}

function breadthText(s: Spread): string {
  return `${plural(s.tests, 'test')} across ${plural(s.modules.size, 'module')} ${s.tests === 1 ? 'shares' : 'share'} it (${splitText(s.failedTests, s.retryTests, s.rerunTests)})`;
}

function hasNetworkError(related: MiscError[]): boolean {
  return related.some((e) => typeof e.statusCode === 'number' || e.type === 'requestfailed');
}

/**
 * Labels every failed and flaky test of one run. `failures` must be the hard failures plus the flaky tests (their
 * failing attempt); breadth is counted over all of them. Pure and order-independent.
 */
export function assessCauses(
  failures: FailureCauseInput[],
  registry: SignatureRegistry,
  ctx: CauseContext
): Map<TestResult, CauseAssessment> {
  // Pass 1: which signatures does each failure match textually, and how widely (tests / modules) in this run?
  const hits = new Map<TestResult, Map<string, SignatureHit>>();
  const spread = new Map<string, Spread>();
  for (const f of failures) {
    const m = new Map<string, SignatureHit>();
    for (const sig of registry.signatures) {
      const hit = matchSignature(sig, f);
      if (!hit) continue;
      m.set(sig.id, hit);
      const s = spread.get(sig.id) ?? newSpread();
      s.tests += 1;
      if (isFlakyLike(f.test)) {
        s.retryTests += 1;
        if (f.test.recoveredOnRerun) s.rerunTests += 1;
      }
      else s.failedTests += 1;
      s.modules.add(deriveModuleFromFile(f.test.file).name);
      spread.set(sig.id, s);
    }
    hits.set(f.test, m);
  }

  const out = new Map<TestResult, CauseAssessment>();
  for (const f of failures) {
    const t = f.test;
    const evidence: string[] = [];
    const myHits = hits.get(t) ?? new Map<string, SignatureHit>();

    // A count mismatch with an HTTP error captured in the same attempt: say they co-occurred, never that one caused the other.
    if (isCountMismatch(failureText(t))) {
      const co = f.related.find((e) => typeof e.statusCode === 'number' && e.statusCode >= 400);
      if (co) {
        let pathOnly = co.url ?? '(no url)';
        try {
          pathOnly = new URL(pathOnly).pathname;
        } catch {
          /* keep as is */
        }
        evidence.push(`an HTTP ${co.statusCode} on ${co.method ?? 'GET'} ${redactSensitiveText(pathOnly)} was captured in the same attempt: it co-occurred with the count mismatch, nothing shows it caused it`);
      }
    }

    // Note ambiguous codes so a reader sees them, but never use them as evidence.
    for (const e of f.related) {
      const amb = registry.ambiguousCodes.find((a) => a.code === e.apiErrorCode);
      if (amb && typeof e.statusCode === 'number') {
        evidence.push(`captured HTTP ${e.statusCode} ${amb.code} — ambiguous, not used as evidence (${amb.note})`);
      }
    }

    let chosen: { sig: FailureSignature; hit: SignatureHit } | null = null;
    const unmet: string[] = [];
    for (const sig of registry.signatures) {
      const hit = myHits.get(sig.id);
      if (!hit) continue;
      const s = spread.get(sig.id) ?? newSpread();
      const breadthOk = s.tests >= sig.minTests && s.modules.size >= sig.minModules;
      const knownOk = sig.orKnownIssue === true && f.knownIssue !== undefined;
      if (breadthOk || knownOk) {
        if (!chosen) chosen = { sig, hit };
        if (knownOk && !breadthOk) {
          evidence.push(`${sig.title}: waived breadth because the failing code has a known-issue match (${f.knownIssue!.file ?? 'known-issues'}:${f.knownIssue!.line})`);
        }
      } else {
        unmet.push(
          `matches "${sig.title}" but only ${plural(s.tests, 'test')} in ${plural(s.modules.size, 'module')} this run (needs ${plural(sig.minTests, 'test')} in ${plural(sig.minModules, 'module')})`
        );
      }
    }

    let assessment: CauseAssessment;
    if (isFlakyLike(t)) {
      const lines = [t.recoveredOnRerun ? `passed only on the rerun (failed ${t.retries} time${t.retries === 1 ? '' : 's'} first) — unstable this run` : `passed on retry (${t.retries} retry${t.retries === 1 ? '' : 's'}) — flaky this run`, ...evidence];
      if (chosen) {
        const s = spread.get(chosen.sig.id)!;
        lines.push(`failing attempt matched ${chosen.sig.id} — ${chosen.sig.title}: ${chosen.hit.how}; ${breadthText(s)}; see ${chosen.sig.kiRef}`);
      }
      lines.push(...unmet);
      assessment = { label: 'flaky', evidence: lines, signatureId: chosen?.sig.id, kiRef: chosen?.sig.kiRef, ...(t.recoveredOnRerun ? { recoveredOnRerun: true } : {}) };
    } else if (chosen) {
      const s = spread.get(chosen.sig.id)!;
      const lines = [`${chosen.sig.id} — ${chosen.sig.title}: ${chosen.hit.how}; ${breadthText(s)}; see ${chosen.sig.kiRef}`, ...evidence];
      assessment = { label: chosen.sig.label, evidence: lines, signatureId: chosen.sig.id, kiRef: chosen.sig.kiRef };
    } else if (unmet.length > 0) {
      assessment = { label: 'unclassified', evidence: [...unmet, ...evidence] };
    } else {
      // No registry signature: the only remaining positive evidence is a locator/assertion failure with no network error.
      const category = classifyFailure(t, f.related);
      if ((category === 'locator' || category === 'assertion') && !hasNetworkError(f.related)) {
        assessment = {
          label: 'test-or-code-suspected',
          evidence: [
            `${category} failure, and no HTTP error or failed request was captured for this test`,
            category === 'assertion'
              ? 'an assertion mismatch can also mean the application changed — read Expected/Received'
              : 'a non-unique or missing locator can also follow an application change',
            ...evidence,
          ],
        };
      } else {
        assessment = {
          label: 'unclassified',
          evidence: [category === 'unknown' ? 'no registry signature matched' : `no registry signature matched (${category} failure)`, ...evidence],
        };
      }
    }

    // Context lines, evidence only — never change the label.
    if (ctx.previousRunFailedTitles !== null && t.status !== 'flaky') {
      const key = normalizeTestTitle(t.title);
      if (ctx.previousRunFailedTitles.some((p) => normalizeTestTitle(p) === key)) {
        assessment.evidence.push('also failed in the previous comparable run');
      }
    }
    const rec = ctx.recurringFailures.find((r) => normalizeTestTitle(r.title) === normalizeTestTitle(t.title));
    if (rec) assessment.evidence.push(`failing in ${rec.countInLastNRuns} of the last ${rec.ofLastNRuns} runs`);
    out.set(t, assessment);
  }

  // WHY (found replaying sandbox 38690038228 from its CI log): in a run dominated by one environment signature, two
  // "assertion failure with no network error" tests were labelled test/code although they most likely hit the same
  // index lag. A test-side cause is not suspected without more evidence while the environment signature dominates.
  const dominant = dominantEnvironmentSignature(out.values(), registry);
  if (dominant) {
    for (const a of out.values()) {
      if (a.label !== 'test-or-code-suspected') continue;
      a.label = 'unclassified';
      a.evidence.unshift(
        `not labelled test/code: ${dominant.count} of ${dominant.total} failures this run share the environment signature "${dominant.title}" (${splitText(dominant.failedCount, dominant.retryCount, dominant.rerunCount)}), so a locator/assertion miss is not attributed to the test code without more evidence`
      );
    }
  }
  return out;
}

function dominantEnvironmentSignature(assessments: Iterable<CauseAssessment>, registry: SignatureRegistry): DominantSignature | undefined {
  // WHY failed and retry are split: a flaky test passed on retry, but its failing attempt still counts toward the
  // signature's breadth. The banner must show both so it agrees with the summary line (which lists flaky separately).
  const bySignature = new Map<string, { failed: number; retry: number; rerun: number }>();
  let failedTotal = 0;
  let retryTotal = 0;
  let rerunTotal = 0;
  for (const a of assessments) {
    if (a.label === 'flaky') {
      retryTotal += 1;
      if (a.recoveredOnRerun) rerunTotal += 1;
    } else failedTotal += 1;
    if (a.signatureId) {
      const c = bySignature.get(a.signatureId) ?? { failed: 0, retry: 0, rerun: 0 };
      if (a.label === 'flaky') {
        c.retry += 1;
        if (a.recoveredOnRerun) c.rerun += 1;
      } else c.failed += 1;
      bySignature.set(a.signatureId, c);
    }
  }
  const total = failedTotal + retryTotal;
  let dominant: DominantSignature | undefined;
  for (const sig of registry.signatures) {
    if (sig.label !== 'environment-suspected') continue;
    const split = bySignature.get(sig.id) ?? { failed: 0, retry: 0, rerun: 0 };
    const count = split.failed + split.retry;
    if (total > 0 && count >= sig.minTests && count / total >= DOMINANT_SHARE && (!dominant || count > dominant.count)) {
      dominant = {
        signatureId: sig.id,
        title: sig.title,
        kiRef: sig.kiRef,
        count,
        total,
        failedCount: split.failed,
        retryCount: split.retry,
        rerunCount: split.rerun,
        failedTotal,
        retryTotal,
        rerunTotal,
        confirmed: sig.confirmed,
        added: sig.added,
        askKylasTeam: sig.confirmed ? sig.askKylasTeam : undefined,
      };
    }
  }
  return dominant;
}

/** Counts per label plus the one environment signature (if any) that covers a large share of the failures. */
export function summarizeCauses(
  assessments: Iterable<CauseAssessment>,
  registry: SignatureRegistry,
  shardCompleteness?: ShardCompleteness | null
): CauseSummary {
  const list = [...assessments];
  const counts: Record<SuspectedCause, number> = {
    'environment-suspected': 0,
    'application-bug-suspected': 0,
    'test-or-code-suspected': 0,
    'known-bug-fixed': 0,
    flaky: 0,
    unclassified: 0,
  };
  for (const a of list) counts[a.label] += 1;
  return { total: list.length, failedTotal: list.length - counts.flaky, retryTotal: counts.flaky, rerunTotal: list.filter((a) => a.recoveredOnRerun).length, counts, dominant: dominantEnvironmentSignature(list, registry), incompleteRun: isIncompleteRun(shardCompleteness) };
}
