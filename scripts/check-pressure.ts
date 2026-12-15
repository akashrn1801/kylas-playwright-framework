/**
 * Offline proof of the "environment pressure" figures (ADR 0030): the counts per layer and per shard, the third-party exclusion, the
 * quiet-run sentence, and the email card, replayed through the real build #240 pipeline with the synthetic events of
 * scripts/fixtures/pressure (README there). Run: npm run check:pressure
 */
import * as fs from 'fs';
import * as path from 'path';
import { summarizePressure, PressureEventLike } from '../src/notifications/EnvironmentPressure';
import { buildJobRecoveryRows } from '../src/notifications/JobStats';
import { EmailTemplate } from '../src/notifications/EmailTemplate';
import { replayBuild240 } from './lib/build240Fixture';

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total += 1;
  if (!ok) failed += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}\n`);
};
const text = (h: string): string => h.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\s+/g, ' ');

const shards = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/pressure/recovery-by-shard.json'), 'utf8')) as Array<{ shard: string; events: PressureEventLike[] }>;

const s = summarizePressure(shards);
// 429 answers: staging-1: smart-lists, share-rules, login = 3; staging-2: the create (given up) + 1 page = 2; staging-5: setup = 1 -> 6
check(s.total.answers429 === 6, 'P1 429 answers: 6 in all (retry events carry their status, page 429s count, Sentry does not)', String(s.total.answers429));
// 5xx: staging-2: 2 on layout + 1 on PUT = 3; staging-5: 1 page 503 -> 4
check(s.total.answers5xx === 4, 'P2 5xx answers: 4 in all', String(s.total.answers5xx));
check(s.total.slow === 2 && s.byLayer.page.slow === 1 && s.byLayer.api.slow === 1, 'P3 slow calls: 2, one page and one api');
check(s.total.retried === 7 && s.total.recovered === 6 && s.total.exhausted === 1, 'P4 repeats 7, recoveries 6, given up 1', JSON.stringify(s.total));
check(s.thirdParty429 === 2, 'P5 the 2 Sentry 429s are counted apart and not as pressure', String(s.thirdParty429));
check(s.byLayer.login.answers429 === 1 && s.byLayer.login.recovered === 1 && s.byLayer.setup.answers429 === 1, 'P6 login and setup have their own rows');
check(s.byShard[0].shard === 'staging-2' && s.byShard[s.byShard.length - 1].shard === 'staging-3', 'P7 shards are ordered by pressure; the quiet one is last', s.byShard.map((x) => x.shard).join());
check(s.total.pages429 === 1, 'P8 the app\'s 429 page is counted');
const quiet = summarizePressure([{ shard: 'staging-1', events: [] }]);
check(/^none recorded/.test(quiet.headline), 'P9 a run with no events says "none recorded"');
check(summarizePressure(undefined).byShard.length === 0, 'P10 no shard data at all does not throw');
check(/6 answers with HTTP 429, 4 with a 5xx, 2 slow calls; the framework repeated 7 times, 6 calls recovered, 1 ended transient and failed/.test(s.headline), 'P11 the headline is one sentence with the numbers', s.headline);

// Load Signals continuity: the setup and login retries of the new policy appear in the old "Setup retry" column
const rows = buildJobRecoveryRows(
  [{ name: 'playwright-selective (shard 1/5)', url: 'https://example.test/j/1', startedAt: '2026-12-09T09:00:00Z', completedAt: '2026-12-09T11:00:00Z', durationMs: 7_200_000, conclusion: 'success' } as never],
  [{ shard: 'staging-1', events: shards[0].events }]
);
check(rows.length === 1 && rows[0].setupRetries === 1, 'P12 a login retry shows in the Load Signals "Setup retry" column', JSON.stringify(rows[0]));

// The email
const r = replayBuild240();
const base = text(r.html);
check(/Environment pressure/.test(base) && /none recorded|answers with HTTP 429/.test(base), 'P13 the email carries an "Environment pressure" card');
r.ctx.miscErrors = { ...(r.ctx.miscErrors ?? ({} as never)), recoveryByShard: shards as never } as never;
const html = new EmailTemplate().htmlReadable(r.ctx);
const t = text(html);
check(/Environment pressure/.test(t) && /6 answers with HTTP 429, 4 with a 5xx, 2 slow calls/.test(t), 'P14 with the fixture events the card shows the headline', t.slice(t.indexOf('Environment pressure'), t.indexOf('Environment pressure') + 300));
check(/API calls \(tests\)/.test(t) && /Login/.test(t) && /Setup \(globalSetup\)/.test(t) && /Browser \(page\)/.test(t) && /Shards with the most pressure/.test(t), 'P15 the card has the four layer rows and the shard table');
check(/2 more 429 answers came from third-party hosts/.test(t), 'P16 the third-party 429s are named apart');
check(Buffer.byteLength(EmailTemplate.compactStyles(html)) < 100 * 1024, 'P17 the email with the card stays under Gmail\'s 100 KB');
// A list page that stayed blank for a whole wait (kind blank-app-page, run #274) is an environment event of its own
const blankRun = summarizePressure([{ shard: 'staging-1', events: [{ kind: 'blank-app-page', outcome: 'failed', timestamp: '2026-12-10T18:38:23.000Z', layer: 'page', detail: 'Reports list: /sales/reports/leads/list' }] }]);
check(blankRun.total.blankPages === 1 && blankRun.byLayer.page.blankPages === 1 && blankRun.byShard[0].counts.blankPages === 1, 'P18 a blank list page is counted on the page layer and on its shard');
check(/a list page stayed blank for a whole wait 1 time/.test(blankRun.headline) && !/^none recorded/.test(blankRun.headline), 'P19 the headline names it, and a run with only that event is not "none recorded"', blankRun.headline);
(r.ctx as { miscErrors?: unknown }).miscErrors = { ...((r.ctx as { miscErrors?: object }).miscErrors ?? {}), recoveryByShard: [{ shard: 'staging-1', events: [{ kind: 'blank-app-page', outcome: 'failed', timestamp: '2026-12-10T18:38:23.000Z', layer: 'page' }] }] } as never;
check(/Blank/.test(text(new EmailTemplate().htmlReadable(r.ctx))), 'P20 the email card has a Blank column');
process.stdout.write(`\n${total - failed}/${total} checks passed\n`);
process.exit(failed === 0 ? 0 : 1);
