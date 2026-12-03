import { logger } from '../utils/logger';

// ADR 0022 (2026-12-03, c1, hardened, end-to-end unproven): what AuthManager.clearStorageStateIfRejected() does once a 401 or a
// sign-out redirect makes it ask the backend about the saved token. It used to UNLINK the shared state file. Stage run 47025905352:
// a worker had written a fresh admin state at 04:17:30 and the other worker's check, started before that and answered after it,
// unlinked the fresh file at 04:17:31.7; the next re-auth found no file to restore userId/tenantId/userName/slingApp from and died
// with "Session for re-auth admin is not whole". Now the file is never removed: it is left alone when it no longer holds the token
// that was judged, and otherwise REPLACED by a fresh login (one atomic temp-then-rename write under the per-role lock). A login that
// hands back the judged token (a session still live on the backend) is reported as 'replaced-same-token', not as a replacement.
export type RejectedSessionOutcome =
  | 'nothing-saved'
  | 'check-failed'
  | 'still-accepted'
  | 'file-changed'
  | 'replaced'
  | 'replaced-same-token'
  | 'login-failed';

export interface RejectedSessionDeps {
  role: string;
  trigger: string;
  /** The access token in the saved state file right now (null = no file or no token). */
  readAccessToken: () => string | null;
  isAccepted: (accessToken: string) => Promise<boolean>;
  /** A fresh login that overwrites the state file atomically (AuthManager.loginAndSaveState: per-role lock, login slot, temp + rename). */
  login: () => Promise<void>;
}

export async function replaceSessionIfRejected(deps: RejectedSessionDeps): Promise<RejectedSessionOutcome> {
  const { role, trigger } = deps;
  const judged = deps.readAccessToken();
  if (!judged) return 'nothing-saved';
  let accepted = true;
  try {
    accepted = await deps.isAccepted(judged);
  } catch (error) {
    logger.warn(`Session check for ${role} after ${trigger} could not be made (${String(error).split('\n')[0]}) — keeping the saved session`);
    return 'check-failed';
  }
  if (accepted) {
    logger.info(`${trigger} for ${role}, but the API still accepts the saved token — keeping the saved session`);
    return 'still-accepted';
  }
  // The check above takes seconds; another worker may have saved a fresh session meanwhile. That file is not what was judged.
  if (deps.readAccessToken() !== judged) {
    logger.info(`${trigger} for ${role}: the saved session was replaced by another worker while it was checked — keeping it`);
    return 'file-changed';
  }
  logger.warn(`${trigger} for ${role} and the API rejects the saved token — replacing the saved session with a fresh login (the file stays in place)`);
  try {
    await deps.login();
  } catch (error) {
    logger.warn(
      `Fresh login for ${role} after ${trigger} failed (${String(error).split('\n')[0]}) — the REJECTED token stays in the state file (its user keys remain for a re-auth to restore), ` +
        'so the next re-auth may fail with 001002 until a login succeeds'
    );
    return 'login-failed';
  }
  // A login inside a live session returns the SAME token (ADR 0017): if the backend still holds the judged session, nothing was replaced.
  if (deps.readAccessToken() === judged) {
    logger.warn(
      `Fresh login for ${role} after ${trigger}: the login returned the same token the API rejected: the session is still live on the backend; logging in cannot replace it`
    );
    return 'replaced-same-token';
  }
  return 'replaced';
}
