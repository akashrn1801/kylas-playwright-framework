/**
 * Offline checks for src/auth/rejectedSession.ts (ADR 0022, c1: hardened, end-to-end unproven): a rejected saved session is
 * REPLACED by a fresh login, never unlinked; a file another worker replaced while the check ran is left alone; and the end state
 * the old unlink produced ("Session for re-auth admin is not whole", stage run 47025905352) cannot be reached while the file stays.
 * Temp directory and fakes only; nothing touches the network or an environment.
 * Run: npm run check:rejected-session
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Page } from '@playwright/test';
import { replaceSessionIfRejected, RejectedSessionOutcome } from '../src/auth/rejectedSession';
import { readAccessTokenFromStateFile } from '../src/auth/sessionCheck';
import { REQUIRED_SESSION_KEYS, putSessionIntoPage } from '../src/auth/stateGuard';

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total += 1;
  if (!ok) failed += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}\n`);
};

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const storedToken = (access: string): string => `${b64({ alg: 'HS256' })}.${b64({ data: { accessToken: access, expiry: Date.now() + 600 * 60_000 } })}.sig`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rejected-session-'));
const stateFile = path.join(dir, 'admin.json');
const USER_KEYS: Record<string, string> = { userId: '17', tenantId: '9', userName: 'Admin', slingApp: 'true' };

/** Same write the real login makes: temp file, then atomic rename. */
function writeState(access: string): void {
  const tmp = `${stateFile}.tmp.${process.pid}`;
  const localStorage = [{ name: 'token', value: storedToken(access) }, ...Object.entries(USER_KEYS).map(([name, value]) => ({ name, value }))];
  fs.writeFileSync(tmp, JSON.stringify({ cookies: [], origins: [{ origin: 'https://app', localStorage }] }));
  fs.renameSync(tmp, stateFile);
}

interface Trace { loginCalls: number; fileMissingAt: string[] }
function run(opts: { isAccepted: (token: string) => Promise<boolean>; login?: () => Promise<void> }): { trace: Trace; outcome: Promise<RejectedSessionOutcome> } {
  const trace: Trace = { loginCalls: 0, fileMissingAt: [] };
  const probe = (where: string): void => { if (!fs.existsSync(stateFile)) trace.fileMissingAt.push(where); };
  const outcome = replaceSessionIfRejected({
    role: 'admin',
    trigger: 'redirect to sign-in',
    readAccessToken: () => readAccessTokenFromStateFile(stateFile),
    isAccepted: async (token) => { probe('during the check'); return opts.isAccepted(token); },
    login: async () => {
      trace.loginCalls += 1;
      probe('login start');
      if (opts.login) await opts.login();
      else writeState('FRESH');
      probe('login end');
    },
  });
  return { trace, outcome };
}
const sleepFree = async (): Promise<void> => { await Promise.resolve(); };

/** Everything the logger prints (console.log writes to stdout) while `fn` runs. */
async function captured(fn: () => Promise<unknown>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown) = (chunk: string | Uint8Array): boolean => { chunks.push(String(chunk)); return true; };
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join('');
}

async function main(): Promise<void> {
  // 1. nothing saved: nothing to do
  fs.rmSync(stateFile, { force: true });
  let r = run({ isAccepted: async () => false });
  check((await r.outcome) === 'nothing-saved' && r.trace.loginCalls === 0, 'no saved session: nothing is checked, nothing is logged in');

  // 2. still accepted: the file is left alone
  writeState('OLD');
  r = run({ isAccepted: async () => true });
  check((await r.outcome) === 'still-accepted' && r.trace.loginCalls === 0 && readAccessTokenFromStateFile(stateFile) === 'OLD', 'a token the API still accepts: the file stays, no login');

  // 3. the check cannot be made: the file is left alone
  r = run({ isAccepted: async () => { throw new Error('network down'); } });
  check((await r.outcome) === 'check-failed' && r.trace.loginCalls === 0 && readAccessTokenFromStateFile(stateFile) === 'OLD', 'a check that cannot be made: the file stays, no login');

  // 4. rejected: replaced by a fresh login, the file exists at every observable point
  r = run({ isAccepted: async () => false });
  const replaced = await r.outcome;
  check(replaced === 'replaced' && r.trace.loginCalls === 1 && readAccessTokenFromStateFile(stateFile) === 'FRESH', 'a rejected token: ONE fresh login replaces the file');
  check(r.trace.fileMissingAt.length === 0 && fs.existsSync(stateFile), 'the state file is present during the check, at the start and the end of the login, and after (never unlinked)', r.trace.fileMissingAt.join(', '));

  // 5. the stage-run-2 race: another worker saves a fresh session while this check is in flight (04:17:30 vs 04:17:31.7)
  writeState('OLD');
  r = run({ isAccepted: async () => { await sleepFree(); writeState('OTHER-WORKER-FRESH'); return false; } });
  check((await r.outcome) === 'file-changed' && r.trace.loginCalls === 0 && readAccessTokenFromStateFile(stateFile) === 'OTHER-WORKER-FRESH', 'a fresh file another worker saved while the check ran is NOT touched (the unlink of 04:17:31.7)');

  // 6. the fresh login fails: the old file stays (its user keys remain available to the next re-auth) and the warning says what that means
  writeState('OLD');
  r = run({ isAccepted: async () => false, login: async () => { throw new Error('login 429'); } });
  let failedOutcome: RejectedSessionOutcome | undefined;
  const failedLog = await captured(async () => { failedOutcome = await r.outcome; });
  check(failedOutcome === 'login-failed' && readAccessTokenFromStateFile(stateFile) === 'OLD' && r.trace.fileMissingAt.length === 0, 'a failed fresh login keeps the old file (no state-less window)');
  check(/REJECTED token stays in the state file/.test(failedLog) && /next re-auth may fail with 001002/.test(failedLog), 'the login-failed warning says the rejected token stays in the file and the next re-auth may fail with 001002', failedLog);

  // 6b. the login hands back the very token the API rejected (a session still live on the backend): named, distinct outcome
  writeState('OLD');
  r = run({ isAccepted: async () => false, login: async () => { writeState('OLD'); } });
  let sameOutcome: RejectedSessionOutcome | undefined;
  const sameLog = await captured(async () => { sameOutcome = await r.outcome; });
  check(sameOutcome === 'replaced-same-token' && r.trace.loginCalls === 1 && readAccessTokenFromStateFile(stateFile) === 'OLD', 'a login that returns the judged token: outcome "replaced-same-token", not "replaced"');
  check(/the login returned the same token the API rejected: the session is still live on the backend; logging in cannot replace it/.test(sameLog), 'the same-token warning names the cause', sameLog);
  check(/outcome !== 'replaced' && outcome !== 'replaced-same-token'/.test(fs.readFileSync(path.resolve(__dirname, '../src/auth/authManager.ts'), 'utf-8')), 'AuthManager still returns true for "replaced-same-token" (as for "replaced")');

  // 7. the end state of the old unlink: a signed-out page + no file = "not whole"; with the file kept the keys come back
  const fakePage = (store: Map<string, string>): Page => {
    const evaluate = async (fn: (arg: unknown) => unknown, arg: unknown): Promise<unknown> => {
      const g = globalThis as unknown as { window?: unknown };
      const previous = g.window;
      g.window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }, location: { href: 'https://app/signIn' } };
      try {
        return fn(arg);
      } finally {
        g.window = previous;
      }
    };
    return { evaluate } as unknown as Page;
  };
  const signedOut = (): Map<string, string> => new Map(); // the app wiped every key on its sign-out
  fs.rmSync(stateFile, { force: true }); // what the old clearStorageState() left behind
  let message = '';
  try { await putSessionIntoPage(fakePage(signedOut()), storedToken('NEW'), stateFile, 're-auth admin'); } catch (e) { message = String(e); }
  check(/Session for re-auth admin is not whole after the token swap: missing localStorage keys userId, tenantId, userName, slingApp/.test(message), 'BEFORE (file unlinked): the signed-out page cannot be restored, "not whole" (stage run 47025905352)', message);
  writeState('OLD'); // c1: the file was kept (or replaced by a whole fresh one)
  const store = signedOut();
  let ok = true;
  try { await putSessionIntoPage(fakePage(store), storedToken('NEW'), stateFile, 're-auth admin'); } catch { ok = false; }
  check(ok && REQUIRED_SESSION_KEYS.every((k) => store.has(k)) && store.get('userId') === '17', 'AFTER (file kept): the same signed-out page gets token + userId, tenantId, userName, slingApp back');

  // 8. static: the rejection path never unlinks, and the freshness skip can be bypassed for a rejected state
  const src = fs.readFileSync(path.resolve(__dirname, '../src/auth/authManager.ts'), 'utf-8');
  const start = src.indexOf('async clearStorageStateIfRejected(');
  const body = src.slice(start, src.indexOf('async clearStorageState(', start)).replace(/\/\/[^\n]*/g, '');
  check(start > 0 && !/unlink|clearStorageState\(|rmSync/.test(body) && body.includes('replaceSessionIfRejected') && body.includes('ignoreFreshness: true'), 'AuthManager.clearStorageStateIfRejected has no unlink/clear/rm and logs in with ignoreFreshness');
  check(/freshLocally = !process\.env\.CI && !options\.ignoreFreshness/.test(src), 'loginAndSaveState: ignoreFreshness only bypasses the LOCAL 1 h freshness skip (CI and "written while waiting" are unchanged)');

  fs.rmSync(dir, { recursive: true, force: true });
  process.stdout.write(failed === 0 ? `\ncheck:rejected-session — all ${total} checks passed\n` : `\ncheck:rejected-session — ${failed} of ${total} check(s) FAILED\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

void main();
