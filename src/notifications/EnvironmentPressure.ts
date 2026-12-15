// "Environment pressure" (ADR 0030): how hard the environment pushed back during a run, counted per layer and per shard from the
// recovery events every worker and globalSetup already write (ErrorCollector -> misc-errors -> merge-misc-errors). Pure: the email,
// scripts/check-pressure.ts and the proof fixtures all call it.
//
// What is counted (an "answer" is one response of the Kylas API; third-party hosts such as Sentry are excluded):
//   429, 5xx   answers that were rate limited / failed: the page layer from the browser's response listener (kinds api-429, api-5xx),
//              the api, login and setup layers from the retry policy's own events (kind api-retry, retrying and failed, which carry the status)
//   slow       calls that took SLOW_CALL_MS or longer (kind slow-call), any layer
//   retried    repeats the policy made;  recovered = calls that succeeded after repeats;  exhausted = calls that ended transient
//   pages429   times the app showed its own "Too many requests at once" page (kind rate-limit-page)
//   blankPages times a list page stayed blank for a whole wait (kind blank-app-page: an app or environment breakage, the test failed by name at once)
import { isThirdPartyUrl } from '../error-collector/errorFilters';

export interface PressureEventLike {
  kind: string;
  outcome: string;
  timestamp: string;
  detail?: string;
  layer?: string;
  status?: number | null;
}

export interface PressureCounts {
  answers429: number;
  answers5xx: number;
  slow: number;
  retried: number;
  recovered: number;
  exhausted: number;
  pages429: number;
  blankPages: number;
}

export const LAYERS = ['api', 'login', 'setup', 'page'] as const;
export type PressureLayer = (typeof LAYERS)[number];

export interface PressureSummary {
  total: PressureCounts;
  byLayer: Record<PressureLayer, PressureCounts>;
  byShard: Array<{ shard: string; counts: PressureCounts }>;
  /** 429 answers from third-party hosts (Sentry telemetry), kept apart: not pressure on the Kylas API. */
  thirdParty429: number;
  /** One plain sentence; "none recorded" when every count is zero. */
  headline: string;
}

export const emptyCounts = (): PressureCounts => ({ answers429: 0, answers5xx: 0, slow: 0, retried: 0, recovered: 0, exhausted: 0, pages429: 0, blankPages: 0 });

export const sumCounts = (c: PressureCounts): number => c.answers429 + c.answers5xx + c.slow + c.retried + c.recovered + c.exhausted + c.pages429 + c.blankPages;

function layerOf(e: PressureEventLike): PressureLayer | null {
  if (e.kind === 'api-429' || e.kind === 'api-5xx' || e.kind === 'rate-limit-page' || e.kind === 'blank-app-page') return 'page';
  const layer = e.layer;
  return (LAYERS as readonly string[]).includes(layer ?? '') ? (layer as PressureLayer) : null;
}

/** Adds one event to `counts`; returns true when it was a third-party 429 (counted by the caller, not here). */
function add(counts: PressureCounts, e: PressureEventLike): void {
  if (e.kind === 'api-429') counts.answers429 += 1;
  else if (e.kind === 'api-5xx') counts.answers5xx += 1;
  else if (e.kind === 'rate-limit-page') counts.pages429 += 1;
  else if (e.kind === 'blank-app-page') counts.blankPages += 1;
  else if (e.kind === 'slow-call') counts.slow += 1;
  else if (e.kind === 'api-retry') {
    if (e.outcome === 'retrying') counts.retried += 1;
    else if (e.outcome === 'recovered') counts.recovered += 1;
    else if (e.outcome === 'failed') counts.exhausted += 1;
    // the answer behind a repeat, and the last answer of a call that gave up, each carry their status
    if ((e.outcome === 'retrying' || e.outcome === 'failed') && typeof e.status === 'number') {
      if (e.status === 429) counts.answers429 += 1;
      else if (e.status >= 500) counts.answers5xx += 1;
    }
  }
}

const PRESSURE_KINDS = new Set(['api-429', 'api-5xx', 'rate-limit-page', 'blank-app-page', 'slow-call', 'api-retry']);

export function summarizePressure(shards: Array<{ shard: string; events: PressureEventLike[] }> | undefined): PressureSummary {
  const total = emptyCounts();
  const byLayer = Object.fromEntries(LAYERS.map((l) => [l, emptyCounts()])) as Record<PressureLayer, PressureCounts>;
  const byShard: PressureSummary['byShard'] = [];
  let thirdParty429 = 0;
  for (const shard of shards ?? []) {
    const counts = emptyCounts();
    for (const e of shard.events) {
      if (!PRESSURE_KINDS.has(e.kind)) continue;
      if ((e.kind === 'api-429' || e.kind === 'api-5xx') && isThirdPartyUrl(e.detail)) {
        if (e.kind === 'api-429') thirdParty429 += 1;
        continue;
      }
      const layer = layerOf(e);
      if (!layer) continue;
      add(counts, e);
      add(total, e);
      add(byLayer[layer], e);
    }
    byShard.push({ shard: shard.shard, counts });
  }
  byShard.sort((a, b) => sumCounts(b.counts) - sumCounts(a.counts) || a.shard.localeCompare(b.shard, undefined, { numeric: true }));
  return { total, byLayer, byShard, thirdParty429, headline: headline(total) };
}

function headline(t: PressureCounts): string {
  if (sumCounts(t) === 0) return 'none recorded: no rate-limited or failed answers, no slow calls and no retries in any shard.';
  const parts = [
    `${t.answers429} answer${t.answers429 === 1 ? '' : 's'} with HTTP 429`,
    `${t.answers5xx} with a 5xx`,
    `${t.slow} slow call${t.slow === 1 ? '' : 's'}`,
  ];
  const framework =
    t.retried + t.recovered + t.exhausted === 0
      ? 'the framework repeated nothing'
      : `the framework repeated ${t.retried} time${t.retried === 1 ? '' : 's'}, ${t.recovered} call${t.recovered === 1 ? '' : 's'} recovered, ${t.exhausted} ended transient and failed`;
  const pages = t.pages429 > 0 ? `; the app showed its 429 page ${t.pages429} time${t.pages429 === 1 ? '' : 's'}` : '';
  const blank = t.blankPages > 0 ? `; a list page stayed blank for a whole wait ${t.blankPages} time${t.blankPages === 1 ? '' : 's'} (the app or the environment, not a slow page)` : '';
  return `${parts.join(', ')}; ${framework}${pages}${blank}.`;
}
