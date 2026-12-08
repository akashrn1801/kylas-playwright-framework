import { expect } from '@playwright/test';

/**
 * Waits `ms` by polling a clock (no `waitForTimeout`): used only between the bounded attempts of the start-up 429 recovery
 * (startupRecovery.ts), where a Retry-After or a short default has to pass before the next attempt. The poll's own timeout
 * is the wait plus a margin, so it cannot run on.
 */
export async function waitForClock(ms: number, description: string): Promise<void> {
  const until = Date.now() + ms;
  await expect.poll(() => Date.now() >= until, { message: description, intervals: [250], timeout: ms + 5000 }).toBe(true);
}
