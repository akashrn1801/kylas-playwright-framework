/** `npm run check:failed-write-tracker`: which failed API responses trackFailedWrites() records as a rejected save (no browser, no network). */
import type { Page, Response } from '@playwright/test';
import { recentFailedWrite, trackFailedWrites } from '../src/utils/failedWriteTracker';

let failed = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}\n`);
  if (!ok) failed++;
};

// A fake page that only keeps the 'response' listener, fed fake responses.
async function recordedFor(method: string, path: string, status: number): Promise<string | null> {
  let listener: ((response: Response) => void) | undefined;
  const page = { on: (_event: string, fn: (response: Response) => void) => (listener = fn) } as unknown as Page;
  trackFailedWrites(page);
  const response = {
    request: () => ({ method: () => method }),
    url: () => `https://example.test${path}`,
    status: () => status,
    json: async () => ({ code: '000000' }),
  } as unknown as Response;
  listener?.(response);
  await new Promise((resolve) => setImmediate(resolve)); // let the async body read settle
  return recentFailedWrite(page);
}

async function main(): Promise<void> {
  const search = await recordedFor('POST', '/v1/ai-agent/search', 400);
  check(search === null, 'POST /v1/ai-agent/search 400 is a read, not recorded', String(search));
  const searchSlash = await recordedFor('POST', '/v1/leads/search/', 500);
  check(searchSlash === null, 'POST /v1/leads/search/ 500 is not recorded', String(searchSlash));

  const deal = await recordedFor('POST', '/v1/deals/', 500);
  check(deal === 'POST /v1/deals/ -> 500 000000', 'POST /v1/deals/ 500 is recorded', String(deal));
  const lead = await recordedFor('POST', '/v1/leads/', 400);
  check(lead === 'POST /v1/leads/ -> 400 000000', 'POST /v1/leads/ 400 is recorded', String(lead));
  const product = await recordedFor('PUT', '/v1/products/1', 500);
  check(product === 'PUT /v1/products/{id} -> 500 000000', 'PUT /v1/products/1 500 is recorded', String(product));

  const reports = await recordedFor('POST', '/v4/reports/deals', 400);
  check(reports === null, 'POST /v4/reports/deals 400 stays excluded', String(reports));
  const researchers = await recordedFor('POST', '/v1/researchers/', 400);
  check(researchers === 'POST /v1/researchers/ -> 400 000000', '/v1/researchers/ (segment is not exactly "search") is recorded', String(researchers));

  process.stdout.write(failed === 0 ? '\ncheck:failed-write-tracker — all checks passed\n' : `\ncheck:failed-write-tracker — ${failed} failed\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

void main();
