/**
 * `npm run check:email-links` (2026-12-09): every link inside the email goes somewhere, and every number that promises cards has the cards. Generated from the
 * same fixtures as the other email checks (every scenario of check:scenarios, builds #239 / #240 / #235, the blocked run, the worst case, today's full suite)
 * and read the way a mail client reads it: the SENT form, with its classes.
 *
 * Fails on:
 *  - a RULE, not only a link: the Result line, every Action Required item and every test named in the Action line holds a link (the tests to their own cards)
 *  - `href="#x"` with no target. A target is an `<a id="x" name="x"></a>` (Outlook desktop follows `name`, ignores an `id` on a cell), and an id that is the
 *    target of a link must not exist anywhere else
 *  - the same id (or name) twice
 *  - a Module Analytics chip whose number differs from the cards behind it: a flaky / on-rerun / failed / skipped chip links to its module side's group in
 *    Flaky Tests / Passed on rerun / Failed Tests / Skipped Tests, and that group holds exactly that many tests (a test's id carries its module side); a
 *    chip with no link; a link into the wrong section
 *  - a section with no way back: every section something links to (tile, summary line, chip, navigation bar) holds a link to Module Analytics and one to the top (Module Analytics itself: the top)
 *  - a CI Job Stats or Load Signals row whose job has a page (GitHub) and no link to it
 * With mutation proofs: each doctored copy of a real email must be reported, the real one must not.
 */
import { SCENARIOS, moduleTableRows } from './check-scenarios';
import { runScenario } from './lib/scenarioKit';
import { buildFullSuiteFixture, buildWorstCaseFixture, replayBuild235 } from './lib/build235Fixture';
import { replayBuild239 } from './lib/build239Fixture';
import { replayBuild240 } from './lib/build240Fixture';
import type { EmailContext } from '../src/notifications/EmailTemplate';
import { normalizeTestTitle } from '../src/notifications/FailureAnalyzer';

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total++;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}\n`);
  if (!ok) failed++;
};

/** The sections of the email: its top-level rows, each starting at "\n<tr". */
const chunksOf = (html: string): string[] => html.split('\n<tr');
const idsOf = (html: string): string[] => [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
const namesOf = (html: string): string[] => [...html.matchAll(/\sname="([^"]+)"/g)].map((m) => m[1]);
/** An Outlook-proof target: an `<a>` carrying the same id and name. */
const targetsOf = (html: string): Set<string> => new Set([...html.matchAll(/<a id="([^"]+)" name="([^"]+)"><\/a>/g)].filter((m) => m[1] === m[2]).map((m) => m[1]));
const textOf = (h: string): string => h.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const SECTION_OF: Record<string, string> = { fl: 'section-flaky-tests', pr: 'section-passed-on-rerun', fa: 'section-failed-tests', sk: 'section-skipped-tests' };

const unescapeHtml = (h: string): string => h.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

export function linkViolations(html: string, ctx?: EmailContext): string[] {
  const jobStats = ctx?.jobStats;
  const out: string[] = [];
  const targets = targetsOf(html);
  const hrefs = [...html.matchAll(/href="#([^"]*)"/g)].map((m) => m[1]);
  for (const h of new Set(hrefs)) {
    if (h === '') out.push('an empty link (href="#")');
    else if (!targets.has(h)) out.push(`href="#${h}" has no target (an <a id="${h}" name="${h}"> is needed; Outlook desktop ignores an id on a cell)`);
  }
  for (const [kind, all] of [['id', idsOf(html)], ['name', namesOf(html)]] as const) {
    const seen = new Set<string>();
    for (const x of all) {
      if (seen.has(x)) out.push(`the ${kind} "${x}" is on more than one element`);
      seen.add(x);
    }
  }
  const chunks = chunksOf(html);
  const chunkOf = (id: string): string | undefined => chunks.find((c) => c.includes(`<a id="${id}" name="${id}"></a>`));
  // the chips: the number and the cards behind it
  for (const row of (moduleTableRows(html) ?? []).filter((r) => !r.totals)) {
    for (const [side, cell] of [['UI', row.ui], ['RBAC', row.rbac]] as const) {
      for (const [kind, count, href] of [['flaky', cell.flaky, cell.href.flaky], ['rerun', cell.rerun, cell.href.rerun], ['failed', cell.fail, cell.href.failed], ['skipped', cell.skipped, cell.href.skipped]] as const) {
        if (count === 0) continue;
        const label = `${row.name} (${side}) ${count} ${kind}`;
        if (!href) { out.push(`${label}: the chip links nowhere`); continue; }
        const prefix = href.slice(0, 2);
        const sideKey = href.slice(3);
        const section = SECTION_OF[prefix];
        const chunk = section ? chunkOf(section) : undefined;
        if (!section || !chunk) { out.push(`${label}: links to #${href}, which is not in a ${section ?? 'known'} section`); continue; }
        if (!chunk.includes(`<a id="${href}" name="${href}"></a>`)) { out.push(`${label}: its group #${href} is not in ${section}`); continue; }
        const cards = new Set([...chunk.matchAll(/<a id="(t-[^"]+)" name="[^"]+"><\/a>/g)].map((m) => m[1]).filter((id) => id.startsWith(`t-${sideKey}-`)));
        if (cards.size !== count) out.push(`${label}: the chip says ${count}, the group has ${cards.size} cards`);
      }
    }
    const failedHere = row.ui.fail + row.rbac.fail > 0;
    if (row.retries > 0 && !row.retriesHref) out.push(`${row.name}: the retries number (${row.retries}) is plain text`);
    else if (row.retriesHref && failedHere && !row.retriesHref.startsWith('t-')) out.push(`${row.name}: it has a failed test but the retries number links to #${row.retriesHref}, not to the failed card`);
    else if (row.retriesHref && !failedHere && !/^(fl|pr)-/.test(row.retriesHref)) out.push(`${row.name}: the retries number links to #${row.retriesHref}, not to a flaky group`);
    if (row.nameHref && !row.nameHref.startsWith('sl-')) out.push(`${row.name}: the module name links to #${row.nameHref}, not to its Slowest tests block`);
  }
  // every section can be left: a link to Module Analytics and one to the top (Module Analytics itself: the top)
  const linked = new Set(hrefs);
  for (const c of chunks) {
    const ids = [...c.matchAll(/<a id="(section-[a-z-]+)" name="\1"><\/a>/g)].map((m) => m[1]).filter((id) => linked.has(id));
    for (const id of ids) {
      const back = c.includes('href="#section-module-analytics"') || c.includes('href="#ma"');
      const top = c.includes('href="#top"');
      if (id === 'section-module-analytics' ? !top : !(back && top)) out.push(`${id} has no way back (${id === 'section-module-analytics' ? 'a link to the top' : 'links to Module Analytics and the top'})`);
    }
  }
  // the top summary and Action Required: every line and item is a link, and each test the Action line names links to its own card
  const lineOf = (label: string): string | null => {
    const at = html.indexOf(`>${label}</strong>`);
    return at < 0 ? null : html.slice(at, html.indexOf('</div>', at));
  };
  const resultLine = lineOf('Result');
  if (resultLine !== null && !/<a href="#/.test(resultLine)) out.push('the Result line has no link');
  const actionLine = lineOf('Action');
  if (actionLine !== null && ctx) {
    const named = (ctx.clusters ?? []).flatMap((c) => c.details).slice(0, 2).map((d) => normalizeTestTitle(d.test.title));
    const linked = [...actionLine.matchAll(/<a href="#(t-[^"]+)"[^>]*>([^<]*)<\/a>/g)].map((m) => unescapeHtml(m[2]));
    if (ctx.report.failed > 0) for (const n of named) if (!linked.some((l) => l.startsWith(n.slice(0, 30)))) out.push(`the Action line names "${n.slice(0, 50)}" without a link to its card`);
  }
  const ar = chunks.find((c) => c.includes('<a id="section-action-required" name="section-action-required"></a>'));
  if (ar) {
    const items = ar.split(/>(?:high|medium|low)<\/span>/).slice(1);
    items.forEach((it, k) => {
      const body = it.slice(0, it.indexOf('</div>'));
      if (!/<a href="#/.test(body)) out.push(`Action Required item ${k + 1} has no link: ${textOf(body).slice(0, 60)}`);
    });
  }
  // a job page belongs to the same repository (and run) as the run link of the email
  if (ctx?.buildUrl && /^https:\/\/github\.com\//.test(ctx.buildUrl)) {
    const run = ctx.buildUrl.replace(/\/+$/, '');
    for (const l of new Set([...html.matchAll(/href="(https:\/\/github\.com\/[^"]*\/job\/\d+)"/g)].map((m) => m[1]))) {
      if (!l.startsWith(`${run}/job/`)) out.push(`the job link ${l} is not under the run link ${run}`);
    }
  }
  // job pages
  if (jobStats) {
    for (const j of jobStats.jobs.filter((x) => x.url)) {
      if (!html.includes(`href="${j.url}"`)) out.push(`the job "${j.name}" has a page (${j.url}) and no link to it`);
    }
    const load = html.indexOf('Load Signals by Job');
    if (load > 0) {
      const table = html.slice(load, html.indexOf('</table>', load));
      for (const r of table.split('<tr').slice(2)) {
        const first = /<td[^>]*>([\s\S]*?)<\/td>/.exec(r)?.[1] ?? '';
        if (first && !/href="https:\/\/github\.com\//.test(first)) out.push(`a Load Signals row has no job link: ${textOf(first).slice(0, 50)}`);
      }
    }
  }
  return out;
}

function main(): void {
  // ── the real emails ──
  const corpus: Array<[string, string, EmailContext | undefined]> = [];
  for (const spec of SCENARIOS) {
    const r = runScenario(spec);
    corpus.push([`scenario ${spec.name}`, r.sent, r.ctx ?? undefined]);
  }
  const b235 = replayBuild235({ withSkipReason: true });
  const full = replayBuild235({ withSkipReason: true, fixture: buildFullSuiteFixture() });
  const b240 = replayBuild240();
  const b239 = replayBuild239();
  corpus.push(['build #235', b235.sent, b235.ctx], ['today\'s full suite', full.sent, full.ctx], ['build #240', b240.sent, b240.ctx], ['build #239', b239.sent, b239.ctx]);
  corpus.push(['worst case', replayBuild235({ fixture: buildWorstCaseFixture() }).sent, undefined]);
  corpus.push(['build #235 blocked', replayBuild235({ blockedBySession: { cause: 'renew-session:failure' } }).sent, undefined]);
  const problems: string[] = [];
  let links = 0;
  let chips = 0;
  for (const [name, html, cx] of corpus) {
    links += (html.match(/href="#/g) ?? []).length;
    chips += (html.match(/class="cp /g) ?? []).length;
    for (const v of linkViolations(html, cx)) problems.push(`${name}: ${v}`);
  }
  check(problems.length === 0, `links: ${corpus.length} emails, ${links} in-page links and ${chips} chips: every link has a target, no id twice, every chip count equals its cards, every section has a way back, job rows link to their pages`, problems.slice(0, 8).join('\n      '));

  // ── the real emails must exercise what is checked (a check that sees nothing proves nothing) ──
  const seen = { flaky: 0, failed: 0, skipped: 0, rerun: 0, jobs: 0 };
  for (const [, html] of corpus) {
    seen.flaky += (html.match(/class="cp cw">\d+ flaky/g) ?? []).length;
    seen.rerun += (html.match(/class="cp cg">\d+ on rerun/g) ?? []).length;
    seen.failed += (html.match(/class="cp cf">\d+ failed/g) ?? []).length;
    seen.skipped += (html.match(/class="cp cs">\d+ skipped/g) ?? []).length;
    seen.jobs += (html.match(/href="https:\/\/github\.com\/[^"]*\/job\/\d+"/g) ?? []).length;
  }
  check(Object.values(seen).every((n) => n > 0), `coverage: the emails hold flaky (${seen.flaky}), on-rerun (${seen.rerun}), failed (${seen.failed}) and skipped (${seen.skipped}) chips and ${seen.jobs} job links`, JSON.stringify(seen));

  // ── mutation proofs: a doctored copy of a real email must be reported ──
  const real = b235.sent;
  const cx = b235.ctx;
  const jobs = cx.jobStats;
  check(linkViolations(real, cx).length === 0, 'mutation base: the real build #235 email has no violation', linkViolations(real, cx).join('; '));
  const firstChip = /<a href="#(fl-[^"]+)" class="cp cw">(\d+) flaky<\/a>/.exec(real);
  const firstFailed = /<a href="#(fa-[^"]+)" class="cp cf">(\d+) failed<\/a>/.exec(real);
  const firstCard = /<a id="(t-[^"]+)" name="[^"]+"><\/a>/.exec(real.slice(real.indexOf('id="section-flaky-tests"')));
  const mutations: Array<[string, string | null, RegExp]> = [
    ['a link to a section that does not exist', real.replace('href="#section-flaky-tests"', 'href="#section-nowhere"'), /has no target/],
    ['a link to a target that is only an id on a cell (no <a name>)', real.replace('<a id="section-skipped-tests" name="section-skipped-tests"></a>', '').replace('<td ', '<td id="section-skipped-tests" '), /has no target/],
    ['a target without the name attribute (Outlook desktop)', firstChip ? real.replace(`<a id="${firstChip[1]}" name="${firstChip[1]}"></a>`, `<a id="${firstChip[1]}"></a>`) : null, /has no target/],
    ['an id used twice (a test card id repeated)', firstCard ? real.replace(firstCard[0], `${firstCard[0]}${firstCard[0]}`) : null, /more than one element/],
    ['a chip whose number is one too many', firstChip ? real.replace(firstChip[0], firstChip[0].replace(`>${firstChip[2]} flaky<`, `>${Number(firstChip[2]) + 1} flaky<`)) : null, /the chip says/],
    ['a failed chip whose number is one too many', firstFailed ? real.replace(firstFailed[0], firstFailed[0].replace(`>${firstFailed[2]} failed<`, `>${Number(firstFailed[2]) + 1} failed<`)) : null, /the chip says/],
    ['a flaky chip that is not a link', firstChip ? real.replace(firstChip[0], `<span class="cp cw">${firstChip[2]} flaky</span>`) : null, /links nowhere/],
    ['a flaky chip that jumps into the Failed Tests section', firstChip ? real.replace(`href="#${firstChip[1]}" class="cp cw"`, `href="#${firstFailed?.[1] ?? 'fa-x'}" class="cp cw"`) : null, /not in a|its group|chip says/],
    ['a test card removed from its group (its target gone)', firstCard ? real.replace(firstCard[0], '') : null, /no target|the chip says/],
    ['a section with its way back removed', real.replace(/(id="section-failed-tests" name="section-failed-tests"><\/a>[\s\S]*?)<\/td><\/tr>/, (m) => m.split('href="#section-module-analytics"').join('href="#x"').split('href="#top"').join('href="#x"')).replace(/href="#x"/g, 'href="#section-flaky-tests"'), /has no way back/],
    ['Module Analytics without its top link', real.replace(/(<a id="section-module-analytics"[\s\S]{0,600}?)<a href="#top">Top<\/a>/, '$1'), /no way back/],
    ['a job row that lost its link', jobs && jobs.jobs.find((j) => j.url) ? real.split(`href="${jobs.jobs.find((j) => j.url)!.url}"`).join('href="https://example.invalid/x"') : null, /no link to it/],
    ['an Action Required item that lost its link', real.replace(/(>(?:high|medium|low)<\/span>\s*)<a href="#[^"]*"[^>]*>([^<]*)<\/a>/, '$1$2'), /Action Required item 1 has no link/],
    ['the last Action Required item (the 4th kind: a performance regression) without a link', real.replace(/(>low<\/span>\s*)<a href="#[^"]*"[^>]*>([^<]*)<\/a>/, '$1$2'), /has no link/],
    ['a test named in the Action line without its link', real.replace(/(>Action<\/strong>[^]*?)<a href="#t-[^"]*"[^>]*>([^<]*)<\/a>/, '$1$2'), /names ".*" without a link/],
    ['a Result line without its link', real.replace(/(>Result<\/strong>)<a href="#[^"]*"[^>]*>([^<]*)<\/a>/, '$1$2'), /Result line has no link/],
    ['the retries number of a row with a failed test as plain text', real.replace(/(<td class="rt[^"]*">)<a href="#t-[^"]*">(\d+)<\/a>/, '$1$2'), /retries number \(\d+\) is plain text/],
    ['a job link that points to another repository', real.replace(/href="https:\/\/github\.com\/akashrn1801\/kylas-playwright-framework\/(actions\/runs\/\d+\/job\/\d+)"/, 'href="https://github.com/other/repo/$1"'), /not under the run link/],
    ['an empty link', real.replace('href="#section-flaky-tests"', 'href="#"'), /empty link/],
  ];
  for (const [what, doctored, expect] of mutations) {
    if (doctored === null || doctored === real) { check(false, `mutation: ${what}`, 'the real email has nothing to doctor here (the proof would prove nothing)'); continue; }
    const found = linkViolations(doctored, cx);
    check(found.some((v) => expect.test(v)), `mutation: ${what} is reported`, found.length === 0 ? 'nothing was reported' : `reported ${found.slice(0, 3).join(' | ')}, expected ${expect}`);
  }

  process.stdout.write(failed === 0 ? `\ncheck:email-links — all ${total} checks pass\n` : `\ncheck:email-links — ${failed} of ${total} FAILED\n`);
  process.exit(failed === 0 ? 0 : 1);
}

if (require.main === module) main();
