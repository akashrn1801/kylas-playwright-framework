/**
 * Writes config/fileDurations.json from one or more Playwright JSON reports (results.json) of real runs: per spec file, the summed duration of
 * the tests' final attempts and the test count, averaged over the reports given. The shard planner packs by these seconds (ADR 0030).
 * Run: npx ts-node scripts/generate-file-durations.ts <results.json> [<results.json> ...]
 */
import * as fs from 'fs';
import * as path from 'path';

interface Suite { file?: string; suites?: Suite[]; specs?: Array<{ file?: string; tests?: Array<{ results?: Array<{ duration?: number; status?: string }> }> }> }

function collect(suite: Suite, into: Map<string, { ms: number; tests: number }>): void {
  for (const spec of suite.specs ?? []) {
    const file = (spec.file ?? suite.file ?? '').replace(/\\/g, '/');
    if (!file) continue;
    for (const t of spec.tests ?? []) {
      const last = (t.results ?? []).filter((r) => r.status !== 'skipped').pop();
      if (!last) continue;
      const e = into.get(file) ?? { ms: 0, tests: 0 };
      e.ms += last.duration ?? 0;
      e.tests += 1;
      into.set(file, e);
    }
  }
  for (const child of suite.suites ?? []) collect(child, into);
}

export function durationsFrom(reports: Suite[][]): Record<string, { seconds: number; tests: number }> {
  const sums = new Map<string, { seconds: number; tests: number; runs: number }>();
  for (const suites of reports) {
    const one = new Map<string, { ms: number; tests: number }>();
    for (const s of suites) collect(s, one);
    for (const [file, v] of one) {
      const e = sums.get(file) ?? { seconds: 0, tests: 0, runs: 0 };
      e.seconds += v.ms / 1000;
      e.tests += v.tests;
      e.runs += 1;
      sums.set(file, e);
    }
  }
  return Object.fromEntries([...sums].map(([f, e]) => [f, { seconds: Math.round(e.seconds / e.runs), tests: Math.round(e.tests / e.runs) }]));
}

if (require.main === module) {
  const inputs = process.argv.slice(2);
  if (inputs.length === 0) throw new Error('usage: generate-file-durations.ts <results.json> [...]');
  const reports = inputs.map((f) => (JSON.parse(fs.readFileSync(f, 'utf8')) as { suites: Suite[] }).suites);
  const files = durationsFrom(reports);
  const out = path.resolve(__dirname, '../config/fileDurations.json');
  fs.writeFileSync(out, JSON.stringify({ generatedFrom: inputs.map((f) => path.basename(path.dirname(path.dirname(f))) + '/' + path.basename(f)), files }, null, 1) + '\n');
  process.stdout.write(`wrote ${Object.keys(files).length} files to ${out}\n`);
}
