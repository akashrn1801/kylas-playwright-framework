import * as fs from 'fs';
import * as path from 'path';
import { buildApiUrl, config } from '../../config/config';
import { readAccessTokenFromStateFile } from './sessionCheck';
import { logger } from '../utils/logger';

// WHY this file (2026-12-04, qa run 47276248898 shard 2): the display name of each role (what an owner/assignee dropdown shows) lives
// in `storageStates/<env>/userNames.json`. globalSetup wrote it only when a listener on the page's GET /v1/users/me answer had
// captured it within 2 s; shard 2 captured nothing for `restricted`, and `BasePage.getLoggedInUserName` then clicked the profile menu of
// the CURRENT page, which is the admin's page when the test asks for 'restricted': it can never return another role's name. This is the
// one resolver for both: file entry for the role, else GET /v1/users/me with THAT role's saved token (written back, other roles kept),
// else an Error naming the role, the file and the status. It never touches a page.

export type NameRole = 'admin' | 'restricted';

const STATE_DIR = path.join(__dirname, 'storageStates', config.env);

/** The display name in a GET /v1/users/me answer (the same fields globalSetup always read), '' when there is none. */
export function displayNameFromMe(body: unknown): string {
  const me = (body ?? {}) as { name?: unknown; fullName?: unknown; firstName?: unknown };
  for (const value of [me.name, me.fullName, me.firstName]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export interface DisplayNameDeps {
  namesFile: string;
  readText: (file: string) => string | null;
  writeText: (file: string, text: string) => void;
  readToken: (role: NameRole) => string | null;
  getMe: (url: string, token: string) => Promise<{ status: number; body: unknown }>;
}

export const defaultDisplayNameDeps: DisplayNameDeps = {
  namesFile: path.join(STATE_DIR, 'userNames.json'),
  readText: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
  // temp file then rename: workers may write the same file at the same moment and a reader must never see half a file
  writeText: (file, text) => {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  },
  readToken: (role) => readAccessTokenFromStateFile(path.join(STATE_DIR, `${role}.json`)),
  getMe: async (url, token) => {
    // bounded like the repo's other API call with a timeout (recordActionsApi.ts): config.timeouts.navigation; an abort rejects into the caller's catch
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(config.timeouts.navigation),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  },
};

function readNames(deps: DisplayNameDeps): Record<string, string> {
  const text = deps.readText(deps.namesFile);
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

/**
 * The display name of `role`. `refresh: true` skips the file entry and asks the API (globalSetup, which has just logged in and must
 * not trust an entry from an earlier run). One API call, no retry: a failure throws, it is never guessed.
 */
export async function resolveUserDisplayName(
  role: NameRole,
  options: { refresh?: boolean } = {},
  deps: DisplayNameDeps = defaultDisplayNameDeps
): Promise<string> {
  const names = readNames(deps);
  if (!options.refresh && names[role]) return names[role];

  const token = deps.readToken(role);
  if (!token) {
    throw new Error(`[userDisplayName] No display name for ${role} in ${deps.namesFile} and no saved access token for ${role} to ask GET /v1/users/me`);
  }
  const url = buildApiUrl('/users/me');
  let answer: { status: number; body: unknown };
  try {
    answer = await deps.getMe(url, token);
  } catch (error) {
    throw new Error(`[userDisplayName] No display name for ${role} in ${deps.namesFile}; GET /v1/users/me did not answer: ${String(error)}`);
  }
  const name = answer.status === 200 ? displayNameFromMe(answer.body) : '';
  if (!name) {
    throw new Error(
      `[userDisplayName] No display name for ${role} in ${deps.namesFile}; GET /v1/users/me for ${role} answered ${answer.status}` +
        `${answer.status === 200 ? ' without name, fullName or firstName' : ''}`
    );
  }
  // merge: re-read right before writing so a name another worker wrote meanwhile is kept
  deps.writeText(deps.namesFile, JSON.stringify({ ...readNames(deps), [role]: name }, null, 2));
  logger.info(`[userDisplayName] Display name for ${role} read from GET /v1/users/me and saved to ${deps.namesFile}`);
  return name;
}
