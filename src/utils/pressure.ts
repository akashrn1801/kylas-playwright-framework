// Wires the pure retry policy (transientPolicy.ts) to the real clock, the logger and the report: every transient answer, repeat,
// recovery, give-up and slow call becomes one recovery event (ADR 0030, "environment pressure"), which rides the existing pipeline
// worker file -> MiscErrorReporter -> merge-misc-errors -> email (docs/REPORTING.md). Counting can never throw or change a result.
import { ErrorCollector, RecoveryEvent } from '../error-collector/ErrorCollector';
import { logger } from './logger';
import {
  LatencyWindow,
  CallKind,
  CallLayer,
  ConcurrencyGate,
  PressureEvent,
  RetryDeps,
  RetryLedger,
  RetryResult,
  Outcome,
  TEST_TIME_RESERVE_MS,
  runWithRetry,
} from './transientPolicy';

/** One ledger per process: the per-test budget is reset by the fixture, the per-run cap lives as long as the process. */
export const retryLedger = new RetryLedger();

// ADR 0030 (load shaping): at most this many API-client calls in flight in one worker. A worker runs its tests one after the other, so
// the gate only matters for a test that fires calls in parallel; it is a cap, not a pacing tool. 0 or less turns it off.
const apiCallLimit = Number(process.env.API_MAX_CONCURRENT ?? 4);
export const apiGate = new ConcurrencyGate(apiCallLimit > 0 ? apiCallLimit : Number.MAX_SAFE_INTEGER);

/** A fresh per-test wait budget; `remainingMs` is the test's own remaining time (Playwright's `testInfo.timeout` less elapsed). */
export function beginPressureTest(remainingMs?: () => number): void {
  retryLedger.beginTest(remainingMs);
}

export function toRecoveryEvent(event: PressureEvent): Omit<RecoveryEvent, 'timestamp' | 'testTitle'> {
  switch (event.type) {
    case 'transient':
      // the page layer's 429 answers are counted by the response listener (kind api-429); no status here so one answer is not counted twice
      return { kind: 'api-retry', outcome: 'retrying', layer: event.layer, status: event.layer === 'page' ? undefined : event.status, waitMs: event.waitMs, attempts: event.attempt, detail: event.label };
    case 'recovered':
      return { kind: 'api-retry', outcome: 'recovered', layer: event.layer, waitMs: event.waitedMs, attempts: event.attempts, detail: event.label };
    case 'exhausted':
      return {
        kind: 'api-retry',
        outcome: 'failed',
        layer: event.layer,
        status: event.layer === 'page' ? undefined : event.status,
        waitMs: event.waitedMs,
        attempts: event.attempts,
        detail: `${event.label}: ${event.reason}`,
      };
    case 'slow':
      return { kind: 'slow-call', outcome: 'observed', layer: event.layer, durationMs: event.durationMs, detail: event.label };
  }
}

export function observePressure(event: PressureEvent): void {
  try {
    ErrorCollector.recordRecoveryEvent(toRecoveryEvent(event));
  } catch {
    /* counting must never change what a call does */
  }
}

const realWait = (ms: number, _description?: string): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Recent call durations in this process (API client, login, page responses): see adaptiveTimeout. */
export const latencyWindow = new LatencyWindow();

/** `baseMs` stretched when the environment has been slow lately, never above `hardCapMs`, never below `baseMs`. A wait that is a bound on "no answer", not an assertion. */
export function adaptiveTimeout(baseMs: number, hardCapMs: number): number {
  return latencyWindow.timeout(baseMs, hardCapMs);
}

/**
 * adaptiveTimeout for a wait that is part of a test: stretched like adaptiveTimeout, and only while the test has the time for it (the stretch never
 * eats into the last TEST_TIME_RESERVE_MS of the test's own timeout); never below `baseMs`, so a short test keeps the wait it always had.
 */
export function adaptiveWait(baseMs: number, hardCapMs: number): number {
  return Math.max(baseMs, Math.min(adaptiveTimeout(baseMs, hardCapMs), testTimeRoomMs()));
}

/** What the running test can still spend on a wait: its remaining timeout less TEST_TIME_RESERVE_MS (Infinity outside a test). */
export function testTimeRoomMs(): number {
  return retryLedger.timeLeftMs() - TEST_TIME_RESERVE_MS;
}

/** The clock and randomness the real calls use. Only scripts/check-transient-retry.ts replaces them (to run the real client without waiting). */
export const retryClock: { wait: (ms: number, description?: string) => Promise<void>; now: () => number; random: () => number } = { wait: realWait, now: (): number => Date.now(), random: (): number => Math.random() };

export function realRetryDeps(layer: CallLayer, label: string, kind: CallKind, extra: Partial<RetryDeps> = {}): RetryDeps {
  return {
    layer,
    label,
    kind,
    ledger: retryLedger,
    wait: (ms, description) => retryClock.wait(ms, description),
    now: () => retryClock.now(),
    random: () => retryClock.random(),
    warn: (text) => logger.warn(text),
    observe: observePressure,
    latency: (ms) => latencyWindow.record(ms),
    ...extra,
  };
}

/**
 * Convenience for callers that make their own HTTP call: runs `attempt` under the shared policy with the real clock, logger and
 * counting. `label` is "METHOD /path" (no query string). Returns the last answer; see runWithRetry.
 */
export function retryTransient<T>(
  layer: CallLayer,
  label: string,
  kind: CallKind,
  attempt: (n: number) => Promise<{ value: T; outcome: Outcome }>,
  extra: Partial<RetryDeps> = {}
): Promise<RetryResult<T>> {
  return runWithRetry(realRetryDeps(layer, label, kind, extra), attempt);
}
