import { request as apiRequest } from '@playwright/test';
import * as fs from 'fs';
import { buildApiUrl } from '../../config/config';
import { retryTransient } from '../utils/pressure';
import { looksLikeTransportError } from '../utils/transientPolicy';

// ADR 0016 (S1) / ADR 0017 (B5): the one way to ask the backend whether an access token is still accepted,
// shared by globalSetup (validation once per role) and AuthManager (before a 401 clears the shared state).

/** The API access token (JWT payload `data.accessToken`) inside the app's stored `token` value, or null. */
export function accessTokenFromStoredToken(storedToken: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(storedToken.split('.')[1], 'base64').toString('utf8')) as {
      data?: { accessToken?: string };
    };
    return payload?.data?.accessToken ?? null;
  } catch {
    return null;
  }
}

/** The API access token stored in a saved storage-state file, or null. */
export function readAccessTokenFromStateFile(stateFile: string): string | null {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      origins?: Array<{ localStorage?: Array<{ name: string; value: string }> }>;
    };
    for (const origin of state.origins ?? []) {
      const entry = origin.localStorage?.find((item) => item.name === 'token');
      const accessToken = entry ? accessTokenFromStoredToken(entry.value) : null;
      if (accessToken) return accessToken;
    }
  } catch {
    /* missing or unreadable file */
  }
  return null;
}

function isRevokedTokenBody(body: string): boolean {
  try {
    return (JSON.parse(body) as { code?: string }).code === '001002';
  } catch {
    return false;
  }
}

// One authenticated, read-only API call per role. Only a transport error, 429 or 5xx is retried (ADR 0014 §1,
// bounded, 3 tries); 401/403 means the session is not usable; any other 4xx is reported with status and body.
export async function tokenAcceptedByApi(role: string, token: string): Promise<boolean> {
  const url = buildApiUrl('/products/layout?view=create');
  const apiContext = await apiRequest.newContext();
  try {
    // ADR 0030: the shared policy paces the repeats (transport error, 429, 5xx: backoff with jitter and Retry-After, counted as
    // layer "setup"); 401/403 and the revoked-token 400 are answers, not transient, and come back at once.
    let answer: { status: number; body: string };
    try {
      const result = await retryTransient<{ status: number; body: string }>(
        'setup',
        `GET /products/layout (session check ${role})`,
        'read',
        async () => {
          const response = await apiContext.get(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
          const status = response.status();
          return {
            value: { status, body: (await response.text()).slice(0, 300) },
            outcome: { status, retryAfter: response.headers()['retry-after'] },
          };
        },
        { isTransportError: looksLikeTransportError }
      );
      answer = result.value;
    } catch (error) {
      throw new Error(`[globalSetup] Session check for ${role}: no response from ${url} (${String(error)})`);
    }
    const { status, body } = answer;
    if (status >= 200 && status < 300) return true;
    if (status === 401 || status === 403) return false;
    // ADR 0017: 400 001002 "not able to recognize you" is how the backend answers a REVOKED token (tokens/refresh
    // or logout by any holder of the account): the session is not usable, not an unexpected error.
    if (status === 400 && isRevokedTokenBody(body)) return false;
    throw new Error(`[globalSetup] Session check for ${role}: HTTP ${status} from ${url}. Response: ${body}`);
  } finally {
    await apiContext.dispose();
  }
}
