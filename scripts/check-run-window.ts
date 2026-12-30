/**
 * Offline checks for src/auth/runWindow.ts (ADR 0017): the session run window scales with the selected tests for
 * local runs, stays at the full window for whole-suite, CI, explicit-override and uncountable selections.
 * Run: npm run check:run-window
 */
import * as fs from 'fs';
import * as path from 'path';
import { ciShortSessionVerdict, effectiveRunWindow, scaledRunWindowMs, selectionArgs, countListedTests, listSelectedTests, RUN_WINDOW_FLOOR_MS } from '../src/auth/runWindow';

let failed = 0;
const check = (ok: boolean, name: string): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed++;
};
const FULL = 4 * 60 * 60 * 1000;
const min = (ms: number): number => Math.round(ms / 60000);
const base = { workers: 4, fullWindowMs: FULL, explicit: false, isCI: false };
const run = (cliArgs: string[], count: number | null, extra: Partial<Parameters<typeof effectiveRunWindow>[0]> = {}) =>
  effectiveRunWindow({ ...base, cliArgs, count: () => count, ...extra });

check(min(scaledRunWindowMs(20, 4, FULL)) === 48, 'scaling: 20 tests on 4 workers = 18 min of work + 30 min margin = 48 min');
check(scaledRunWindowMs(1, 4, FULL) === RUN_WINDOW_FLOOR_MS, 'scaling: one test is never below the 45 min floor');
check(scaledRunWindowMs(957, 4, FULL) === FULL, 'scaling: a whole suite is capped at the full window');
check(scaledRunWindowMs(5, 4, FULL) <= scaledRunWindowMs(50, 4, FULL), 'scaling: more tests never shrink the window');

const node = ['/usr/bin/node', '/x/playwright', 'test'];
check(run([...node, 'tests/ui/tasks/tasks.spec.ts', '--workers=4', '--max-failures=1'], 34).windowMs === scaledRunWindowMs(34, 4, FULL), 'a file filter is scaled to its count');
check(run([...node, '--grep', 'admin should add a task', '--project=chromium'], 3).windowMs < FULL, 'a --grep alone is scaled');
check(run([...node, '--project=chromium', '--workers=4'], 957).windowMs === FULL, 'no file/grep filter (whole suite) keeps the full window');
check(run([...node, 'tests/ui/tasks/tasks.spec.ts'], 34, { isCI: true }).windowMs === FULL, 'CI keeps the full window');
check(run([...node, 'tests/ui/tasks/tasks.spec.ts'], 34, { explicit: true }).windowMs === FULL, 'an explicit SESSION_MIN_REMAINING_FOR_RUN_MS wins (the setup uses its value as the full window)');
check(run([...node, 'tests/ui/tasks/tasks.spec.ts'], null).windowMs === FULL, 'a selection that cannot be counted keeps the full window');
check(run([...node, 'tests/ui/tasks/tasks.spec.ts'], 0).windowMs === FULL, 'an empty selection keeps the full window');
check(run(['/usr/bin/node', '/x/playwright', 'show-report'], 5).windowMs === FULL, 'a command that is not `test` keeps the full window');

const sel = selectionArgs([...node, 'a.spec.ts', '--workers', '4', '-j', '2', '--grep=foo', '--repeat-each', '3', '--max-failures=1', '--retries=0', '--reporter=list']);
check(JSON.stringify(sel?.args) === JSON.stringify(['a.spec.ts', '--grep=foo', '--repeat-each', '3']), 'selectionArgs keeps filters, --grep and --repeat-each; drops workers/retries/reporter and their values');
check(selectionArgs([...node, '--workers', '4'])?.hasFilter === false, 'selectionArgs: a separate flag value is never read as a file filter');
check(countListedTests('[dotenv] banner {x}\n{"suites":[{"suites":[{"specs":[{"tests":[1,2]},{"tests":[3]}]}]}]}') === 3, 'countListedTests sums tests, tolerating a banner before the JSON');

// --repeat-each and --project reach the count (both spellings), so the window follows what really runs.
const flagsA = selectionArgs([...node, 'a.spec.ts', '--repeat-each', '3', '--project', 'firefox'])?.args;
const flagsB = selectionArgs([...node, 'a.spec.ts', '--repeat-each=3', '--project=firefox'])?.args;
check(JSON.stringify(flagsA) === JSON.stringify(['a.spec.ts', '--repeat-each', '3', '--project', 'firefox']), 'selectionArgs keeps "--repeat-each 3" and "--project firefox" (separate value tokens)');
check(JSON.stringify(flagsB) === JSON.stringify(['a.spec.ts', '--repeat-each=3', '--project=firefox']), 'selectionArgs keeps "--repeat-each=3" and "--project=firefox" (inline values)');
let seen: string[] = [];
effectiveRunWindow({ ...base, cliArgs: [...node, 'a.spec.ts', '--repeat-each=3', '--project=chromium', '--workers=4'], count: (a) => ((seen = a), 10) });
check(seen.includes('--repeat-each=3') && seen.includes('--project=chromium') && !seen.includes('--workers=4'), 'effectiveRunWindow hands --repeat-each and --project (not --workers) to the counter');
check(run([...node, 'a.spec.ts', '--repeat-each=3'], 90).windowMs > run([...node, 'a.spec.ts'], 30).windowMs, 'a repeated selection (3x the count) gets a longer window');
check(countListedTests('{ quiet: true }\n{\n  "suites": [{"specs":[{"tests":[1,2]}]}]\n}') === 2, 'countListedTests skips a banner line that itself starts with a brace');

// Real `--list` on one spec file: the count follows --repeat-each and --project.
const spec = 'tests/ui/tasks/tasks.spec.ts';
const one = listSelectedTests([spec, '--project=chromium']);
const three = listSelectedTests([spec, '--project=chromium', '--repeat-each=3']);
const all = listSelectedTests([spec]);
check(one !== null && one > 0 && three === one * 3, `real --list: --repeat-each=3 triples the count (${one} -> ${three})`);
check(one !== null && all !== null && all >= one, `real --list: no --project counts every configured project (${all} >= ${one} for chromium)`);

// ADR 0022: a short session in CI warns by default and fails at minute 1 only for a job that sets SESSION_ENFORCE_WINDOW=1
// (qa, stage and sandbox shard + formFields + shortcuts stage steps: 9 steps; the rerun-failed step of qa and stage enforces its own 75 min window, see check-ci-uploads.ts rule W7;
// sandbox's rerun-failed step and every other workflow stay warn-only).
const shortSession = { role: 'admin', endIso: '2026-12-03T04:28:25.883Z', minutesLeft: 72, windowMin: 240 };
const warned = ciShortSessionVerdict({ ...shortSession, enforce: false });
const failedVerdict = ciShortSessionVerdict({ ...shortSession, enforce: true });
check(warned.action === 'warn' && /WARNING: the admin session ends at 2026-12-03T04:28:25.883Z \(72 min left\), less than the 240 min run window/.test(warned.message), 'not opted in (dev smoke, Jenkins, prod): a short CI session only warns, as before');
check(failedVerdict.action === 'fail' && /72 min left/.test(failedVerdict.message) && /04:28:25.883Z/.test(failedVerdict.message) && /240 min run window/.test(failedVerdict.message), 'opted in: a short session fails and names the end time, minutes left and window');
check(/SAME token/.test(failedVerdict.message) && /renew-session/.test(failedVerdict.message) && /re-run the WHOLE workflow/.test(failedVerdict.message) && /no test ran/.test(failedVerdict.message), 'the failure names the cause (same token), the job that should have prevented it, the fix and that no test ran');
const lateAttempt = ciShortSessionVerdict({ ...shortSession, enforce: true, runAttempt: 2 });
check(/attempt 2/.test(lateAttempt.message) && /"Re-run all jobs"/.test(lateAttempt.message) && /"Re-run failed jobs"/.test(lateAttempt.message) && /no test ran/.test(lateAttempt.message), 'attempt 2: the failure names the attempt and says to use "Re-run all jobs", not "Re-run failed jobs"');
check(!/attempt \d/.test(failedVerdict.message) && /"Re-run all jobs"/.test(failedVerdict.message), 'attempt 1 (or unknown): no attempt wording, still names "Re-run all jobs"');
check(ciShortSessionVerdict({ ...shortSession, enforce: true, runAttempt: 1 }).message === failedVerdict.message, 'attempt 1 gives the same message as no attempt');
check(ciShortSessionVerdict({ ...shortSession, enforce: false, runAttempt: 2 }).message === warned.message, 'attempt 2 without the opt-in still only warns, unchanged');
// Mutations of the new attempt rule: each broken message must be rejected by the same predicate the real message passes.
const attemptRule = (m: string): boolean => /attempt 2/.test(m) && /"Re-run all jobs"/.test(m) && /"Re-run failed jobs"/.test(m);
check(attemptRule(lateAttempt.message), 'mutation base: the real attempt 2 message satisfies the rule');
check(!attemptRule(lateAttempt.message.replace(/attempt 2/g, 'attempt')), 'mutation: a message that drops the attempt number is caught');
check(!attemptRule(lateAttempt.message.replace(/"Re-run all jobs"/g, 'the workflow')), 'mutation: a message that does not name "Re-run all jobs" is caught');
check(!attemptRule(failedVerdict.message), 'mutation: the attempt-1 message used for attempt 2 (no attempt branch) is caught');
check(!/password|secret|Bearer/i.test(failedVerdict.message + warned.message), 'neither message carries a credential word');
const wfText = (name: string): string => fs.readFileSync(path.resolve(__dirname, '../.github/workflows', name), 'utf-8');
const enforcing = (name: string): string[] =>
  [...wfText(name).matchAll(/      - name: (Run [^\n]*)\n(?:        if: [^\n]*\n)?        env:\n(?:          [^\n]*\n|          #[^\n]*\n)*?          SESSION_ENFORCE_WINDOW: '1'\n/g)].map((m) => m[1]);
for (const file of ['qa.yml', 'stage.yml', 'sandbox.yml']) {
  const steps = enforcing(file);
  check(steps.length === 3 && steps.some((s) => /^Run (regression tests|full suite|selective tests) \(shard/.test(s)) && steps.some((s) => /^Run formFields tests for \$\{\{ matrix\.entity/.test(s)) && steps.some((s) => /^Run formFields tests for shortcuts/.test(s)), `${file}: SESSION_ENFORCE_WINDOW=1 is on exactly the shard step, the formFields step and the shortcuts stage step`);
}
check((wfText('sandbox.yml').match(/SESSION_ENFORCE_WINDOW/g) ?? []).length === 3, 'sandbox.yml: SESSION_ENFORCE_WINDOW appears exactly three times (shard, formFields, shortcuts stage); the rerun-failed and renew-session jobs do not set it');
// Manual rerun-failed.yml (dispatch-only, unproven, KI-104): its own 75 min window and the "wait" message, because it has no renew-session.
const waitVerdict = ciShortSessionVerdict({ ...shortSession, enforce: true, windowFix: 'wait' });
check(waitVerdict.action === 'fail' && /requires the window \(SESSION_ENFORCE_WINDOW=1\)/.test(waitVerdict.message) && /dispatch it again after 2026-12-03T04:28:25.883Z/.test(waitVerdict.message) && /no renew-session job/.test(waitVerdict.message) && /no test ran/.test(waitVerdict.message), 'wait variant: names the end time, says there is no renew-session job and to dispatch again later');
check(!/Re-run all jobs|Re-run failed jobs|WHOLE workflow/.test(waitVerdict.message), 'wait variant: gives no re-run advice (the manual workflow has no renew-session to run first)');
check(ciShortSessionVerdict({ ...shortSession, enforce: true, windowFix: 'renew' }).message === failedVerdict.message, 'windowFix renew (default) leaves the qa/stage message unchanged');
check(ciShortSessionVerdict({ ...shortSession, enforce: false, windowFix: 'wait' }).message === warned.message, 'wait variant without the opt-in still only warns');
const rerunRule = (t: string): boolean =>
  (t.match(/SESSION_ENFORCE_WINDOW: '1'/g) ?? []).length === 1 &&
  /SESSION_MIN_REMAINING_FOR_RUN_MS: '4500000'/.test(t) &&
  /SESSION_WINDOW_FIX: wait/.test(t) &&
  t.includes("grep -q 'requires the window (SESSION_ENFORCE_WINDOW=1)' reports/rerun/rerun.log") &&
  /grep -q '[^\n]*\n\s+echo "::error[^\n]*\n\s+exit 1\n\s+fi/.test(t) &&
  t.includes(waitVerdict.message.match(/requires the window \(SESSION_ENFORCE_WINDOW=1\)/)?.[0] ?? '#');
const rerunText = wfText('rerun-failed.yml');
check(rerunRule(rerunText), 'rerun-failed.yml: one enforced 75 min window (4500000), the "wait" message variant, and the step stops (exit 1) when the window is refused');
check(!rerunRule(rerunText.replace("SESSION_ENFORCE_WINDOW: '1'", "SESSION_ENFORCE_WINDOW: '0'")), 'mutation: rerun-failed.yml without the opt-in is caught');
check(!rerunRule(rerunText.replace("'4500000'", "'14400000'")), 'mutation: rerun-failed.yml with the 240 min window instead of 75 is caught');
check(!rerunRule(rerunText.replace('SESSION_WINDOW_FIX: wait', 'SESSION_WINDOW_FIX: renew')), 'mutation: rerun-failed.yml with the renew message (no renew-session exists there) is caught');
check(!rerunRule(rerunText.replace(/(rerun\.log; then\n\s+echo [^\n]*\n\s+)exit 1/, '$1exit 0')), 'mutation: rerun-failed.yml that carries on to history and email after a refused window is caught');
check(!rerunRule(rerunText.replace("grep -q 'requires the window (SESSION_ENFORCE_WINDOW=1)'", "grep -q 'something else'")), 'mutation: rerun-failed.yml that greps a marker the message does not carry is caught');
for (const file of ['dev.yml', 'prod.yml', 'main.yml', 'staging-promotion-gate.yml']) {
  check(!wfText(file).includes('SESSION_ENFORCE_WINDOW'), `${file}: no SESSION_ENFORCE_WINDOW (unchanged behaviour)`);
}
for (const file of ['Jenkinsfile', 'Jenkinsfile.qa', 'Jenkinsfile.staging', 'Jenkinsfile.prod', 'Jenkinsfile.sandbox']) {
  check(!fs.readFileSync(path.resolve(__dirname, '..', file), 'utf-8').includes('SESSION_ENFORCE_WINDOW'), `${file}: no SESSION_ENFORCE_WINDOW (unchanged behaviour)`);
}

if (failed > 0) {
  console.log(`\ncheck:run-window — ${failed} check(s) FAILED`);
  process.exit(1);
}
console.log('\ncheck:run-window — all checks passed');
