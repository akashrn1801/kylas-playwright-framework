/** `npm run check:user-display-name`: how resolveUserDisplayName() finds a role's display name (no browser, no network, no real files). */
import { DisplayNameDeps, resolveUserDisplayName } from '../src/auth/userDisplayName';

let failed = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}\n`);
  if (!ok) failed++;
};

const NAMES = '/fake/storageStates/qa/userNames.json';

interface Fake {
  deps: DisplayNameDeps;
  files: Map<string, string>;
  calls: Array<{ url: string; token: string }>;
}

function fake(options: {
  names?: Record<string, string>;
  tokens?: Partial<Record<'admin' | 'restricted', string>>;
  answer?: { status: number; body: unknown } | Error;
}): Fake {
  const files = new Map<string, string>();
  if (options.names) files.set(NAMES, JSON.stringify(options.names));
  const calls: Array<{ url: string; token: string }> = [];
  const deps: DisplayNameDeps = {
    namesFile: NAMES,
    readText: (file) => files.get(file) ?? null,
    writeText: (file, text) => void files.set(file, text),
    readToken: (role) => options.tokens?.[role] ?? null,
    getMe: async (url, token) => {
      calls.push({ url, token });
      if (options.answer instanceof Error) throw options.answer;
      return options.answer ?? { status: 500, body: null };
    },
  };
  return { deps, files, calls };
}

async function failureOf(run: () => Promise<string>): Promise<string> {
  try {
    await run();
    return '';
  } catch (error) {
    return String(error);
  }
}

async function main(): Promise<void> {
  // file hit: no API call, no write
  const hit = fake({ names: { admin: 'Ada Admin', restricted: 'Rae Restricted' } });
  const hitName = await resolveUserDisplayName('restricted', {}, hit.deps);
  check(hitName === 'Rae Restricted', 'file entry for the role is returned', hitName);
  check(hit.calls.length === 0, 'a file hit makes no API call', String(hit.calls.length));

  // file lacks the role: this role's token is used, the answer is written back, the other role stays
  const missing = fake({
    names: { admin: 'Ada Admin' },
    tokens: { admin: 'admin-token', restricted: 'restricted-token' },
    answer: { status: 200, body: { name: ' Rae Restricted ' } },
  });
  const missingName = await resolveUserDisplayName('restricted', {}, missing.deps);
  check(missingName === 'Rae Restricted', 'missing role: the name comes from GET /v1/users/me (trimmed)', missingName);
  check(missing.calls.length === 1 && missing.calls[0].token === 'restricted-token', "the call carries THAT role's token", JSON.stringify(missing.calls));
  check(/\/v1\/users\/me$/.test(missing.calls[0]?.url ?? ''), 'the call is GET .../v1/users/me', missing.calls[0]?.url ?? '');
  const written = JSON.parse(missing.files.get(NAMES) ?? '{}') as Record<string, string>;
  check(written.restricted === 'Rae Restricted' && written.admin === 'Ada Admin', 'written back with the other role kept', JSON.stringify(written));

  // no file at all: created with just this role
  const noFile = fake({ tokens: { restricted: 't' }, answer: { status: 200, body: { fullName: 'Rae R' } } });
  await resolveUserDisplayName('restricted', {}, noFile.deps);
  check(noFile.files.get(NAMES) === JSON.stringify({ restricted: 'Rae R' }, null, 2), 'no file yet: it is created with this role', noFile.files.get(NAMES) ?? '(none)');

  // refresh: the stale file entry is not trusted
  const refresh = fake({ names: { restricted: 'Old Name' }, tokens: { restricted: 't' }, answer: { status: 200, body: { name: 'New Name' } } });
  const refreshed = await resolveUserDisplayName('restricted', { refresh: true }, refresh.deps);
  check(refreshed === 'New Name' && refresh.calls.length === 1, 'refresh asks the API even when the file has the role', refreshed);

  // failures throw by name: role, file path, status
  const apiFail = fake({ tokens: { restricted: 't' }, answer: { status: 401, body: null } });
  const apiMessage = await failureOf(() => resolveUserDisplayName('restricted', {}, apiFail.deps));
  check(apiMessage.includes('restricted') && apiMessage.includes(NAMES) && apiMessage.includes('401'), 'API 401 throws naming role, path and status', apiMessage);
  check(!apiFail.files.has(NAMES), 'a failed answer writes nothing', '');
  const emptyBody = fake({ tokens: { restricted: 't' }, answer: { status: 200, body: {} } });
  const emptyMessage = await failureOf(() => resolveUserDisplayName('restricted', {}, emptyBody.deps));
  check(emptyMessage.includes('restricted') && emptyMessage.includes('200'), '200 without a name field throws', emptyMessage);
  const down = fake({ tokens: { restricted: 't' }, answer: new Error('socket hang up') });
  const downMessage = await failureOf(() => resolveUserDisplayName('restricted', {}, down.deps));
  check(downMessage.includes('restricted') && downMessage.includes(NAMES) && downMessage.includes('socket hang up'), 'a transport error throws naming role and path', downMessage);
  const aborted = fake({ tokens: { restricted: 't' }, answer: new DOMException('The operation was aborted due to timeout', 'TimeoutError') });
  const abortedMessage = await failureOf(() => resolveUserDisplayName('restricted', {}, aborted.deps));
  check(
    abortedMessage.includes('did not answer') && abortedMessage.includes('restricted') && abortedMessage.includes(NAMES),
    'a getMe that aborts (timeout) throws "did not answer" naming role and file',
    abortedMessage
  );
  const noToken = fake({ answer: { status: 200, body: { name: 'x' } } });
  const noTokenMessage = await failureOf(() => resolveUserDisplayName('restricted', {}, noToken.deps));
  check(noTokenMessage.includes('restricted') && noTokenMessage.includes(NAMES) && noToken.calls.length === 0, 'no saved token throws and makes no call', noTokenMessage);

  // never a page: the resolver's signature takes no Page, and BasePage only delegates
  check(resolveUserDisplayName.length <= 3, 'resolver takes role, options and deps only (no Page)', String(resolveUserDisplayName.length));

  process.stdout.write(failed === 0 ? '\ncheck:user-display-name — all checks passed\n' : `\ncheck:user-display-name — ${failed} failed\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

void main();
