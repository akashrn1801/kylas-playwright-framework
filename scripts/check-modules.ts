/**
 * `npm run check:modules` (2026-12-08): the Module Analytics table cannot silently miss a module. The modules are read from the spec files on the disk
 * (src/notifications/SpecModules.ts, through the same deriveModuleFromFile that names the modules of a run); no list of names exists anywhere to go stale.
 *   1. every spec file gets a module name, and a Field-Limit entity (leadFieldLimits -> Leads) matches a module folder
 *   2. no two folders or files collapse into one row (one source per module and side)
 *   3. a synthetic run with one test per spec file, rendered through the real EmailTemplate, has a row for every module AND side ("Leads (UI)", "Leads (RBAC)")
 *   4. config/expected-test-counts.json names exactly the spec files on the disk
 *   5. every src/modules/<m> folder has a spec of its own or is imported by a spec
 * Then offline self-tests prove each check fails on a broken input, and that the "not in this run" rows appear only where they should.
 * Nothing is sent, no browser starts, nothing touches the network.
 */
import * as fs from 'fs';
import * as path from 'path';
import { moduleCoverageViolations, allModulesTable, notInRunNames, moduleTableLayoutViolations, modulesCountViolations, rowOrder as rowSort, splitRowName, ExpectedModule } from './check-scenarios';
import { many, runScenario } from './lib/scenarioKit';
import { collapseProblems, countsProblems, defaultTestsRoot, groupSpecModules, listSpecFiles, listSrcModuleDirs, nameProblems, readSpecTexts, srcModuleProblems } from './lib/specModules';
import { moduleDirNames } from '../src/notifications/ReportParser';

let failed = 0;
let total = 0;
const check = (ok: boolean, name: string, detail = ''): void => {
  total++;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}\n`);
  if (!ok) failed++;
};
const side = (f: string): 'UI' | 'RBAC' => (f.startsWith('rbac/') ? 'RBAC' : 'UI');

/** One passed test per spec file, as a run's report would have them. */
const expectedFor = (files: string[], dirs: string[]): ExpectedModule[] => {
  const out: ExpectedModule[] = [];
  for (const m of groupSpecModules(files, dirs)) {
    for (const s of m.sides) out.push({ name: m.name, type: s, total: m.files.filter((f) => side(f) === s).length });
  }
  return out;
};
const defsFor = (files: string[]) => files.flatMap((f, i) => many(1, 'passed', f.replace(/\W+/g, ' '), f, 100 + i));
const render = (files: string[], extra: { baseline?: boolean; completeness?: Record<string, unknown> } = {}): string =>
  runScenario({
    name: 'check-modules', title: 'check:modules', expect: 'one row per module', first: defsFor(files), rerun: false,
    ...(extra.baseline ? { suiteBaseline: { 'UI:any': 1 } } : {}),
    ...(extra.completeness ? { completeness: extra.completeness as never } : {}),
  }).html;

// ── the real repository ──
const root = defaultTestsRoot();
const files = listSpecFiles(root);
const dirs = moduleDirNames(root);
const modules = groupSpecModules(files, dirs);
process.stdout.write(`INFO  ${files.length} spec files -> ${modules.length} modules: ${modules.map((m) => `${m.name} (${m.sides.join('+')}, ${m.files.length})`).join(', ')}\n`);

const c1 = nameProblems(files, dirs);
check(c1.length === 0, '1. every spec file has a module name and every Field-Limit entity matches a module folder', c1.join('\n      '));
const c2 = collapseProblems(files, dirs);
check(c2.length === 0, '2. no two folders or files collapse into one module row', c2.join('\n      '));
const html = render(files);
const c3 = moduleCoverageViolations(html, expectedFor(files, dirs));
check(c3.length === 0, `3. the email of a run with one test per spec file has a row for every module side (${modules.length} modules, ${expectedFor(files, dirs).length} rows)`, c3.join('\n      '));
let perFileKeys: string[] = [];
try {
  perFileKeys = Object.keys((JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config', 'expected-test-counts.json'), 'utf-8')) as { perFile: Record<string, number> }).perFile);
} catch (e) {
  check(false, '4. config/expected-test-counts.json is readable', String(e));
}
const c4 = countsProblems(files, perFileKeys);
check(c4.length === 0, '4. config/expected-test-counts.json names exactly the spec files on the disk', c4.join('\n      '));
const c5 = srcModuleProblems(listSrcModuleDirs(), files, readSpecTexts(files, root));
check(c5.length === 0, '5. every src/modules folder has a spec of its own or is imported by a spec', c5.join('\n      '));

// ── self-tests: each check fails on a broken input ──
const okFiles = ['ui/leads/leads.spec.ts', 'ui/meetings/meetings.spec.ts', 'ui/companies/companies.spec.ts', 'ui/formFields/leadFieldLimits.spec.ts', 'ui/formFields/companyFieldLimits.spec.ts', 'rbac/leads.rbac.spec.ts'];
const okDirs = ['leads', 'meetings', 'companies'];
check(nameProblems(okFiles, okDirs).length === 0, 'self-test 1: a clean file set has no name problem', nameProblems(okFiles, okDirs).join('; '));
const noFolder = nameProblems([...okFiles, 'ui/formFields/widgetFieldLimits.spec.ts'], okDirs);
check(noFolder.length === 1 && /"widget" matches no module folder \(tried widget, widgets;/.test(noFolder[0]) && noFolder[0].includes('ui/formFields/widgetFieldLimits.spec.ts'), 'self-test 1: a Field-Limit entity with no folder is named with the file and the names tried', noFolder.join('; '));
check(nameProblems(['ui/formFields/companyFieldLimits.spec.ts'], okDirs).length === 0 && groupSpecModules(['ui/formFields/companyFieldLimits.spec.ts', 'ui/formFields/leadFieldLimits.spec.ts'], okDirs).map((m) => m.name).join('|') === 'Companies — Field Limits|Leads — Field Limits', 'self-test 1: singular entities resolve to the plural folders (company -> Companies, lead -> Leads), irregular plural included');
check(nameProblems(['stray.spec.ts'], okDirs).length === 1, 'self-test 1: a spec outside tests/ui and tests/rbac has no module name');
check(collapseProblems(okFiles, okDirs).length === 0, 'self-test 2: a clean file set has no collapse');
check(collapseProblems([...okFiles, 'ui/Leads/other.spec.ts'], okDirs).length === 1, 'self-test 2: two folders that differ only in case collapse into one row');
check(collapseProblems([...okFiles, 'ui/formFields/leadsFieldLimits.spec.ts'], okDirs).length === 1, 'self-test 2: two Field-Limit files for one entity (lead and leads) collapse into one row');
check(collapseProblems([...okFiles, 'ui/leads/second.spec.ts', 'ui/meetings/login.spec.ts'], okDirs).length === 0, 'self-test 2: several spec files in one folder are one source (a login spec inside Dashboard is not a collapse)');
const everyOk = render(okFiles);
check(moduleCoverageViolations(everyOk, expectedFor(okFiles, okDirs)).length === 0, 'self-test 3: the email of the clean set has every row');
const dropped = everyOk.replace(/<tr style="border-bottom[^>]*>(?:(?!<\/tr>)[\s\S])*>Meetings \(UI\)<\/td>[\s\S]*?<\/tr>/, '');
check(dropped !== everyOk && moduleCoverageViolations(dropped, expectedFor(okFiles, okDirs)).some((m) => /Meetings \(UI\) is in the results but has no row/.test(m)), 'self-test 3: a module side whose row is missing from the email is reported');
const oneSide = everyOk.replace(/<tr style="border-bottom[^>]*>(?:(?!<\/tr>)[\s\S])*>Leads \(RBAC\)<\/td>[\s\S]*?<\/tr>/, '');
check(oneSide !== everyOk && moduleCoverageViolations(oneSide, expectedFor(okFiles, okDirs)).some((m) => /Leads \(RBAC\) is in the results but has no row/.test(m)) && !moduleCoverageViolations(oneSide, expectedFor(okFiles, okDirs)).some((m) => /Leads \(UI\)/.test(m)), 'self-test 3: with Leads (UI) shown, a missing Leads (RBAC) row alone is reported');
const rowNames = (allModulesTable(everyOk) ?? []).map((r) => r.name);
check(rowNames.includes('Leads (UI)') && rowNames.includes('Leads (RBAC)') && rowNames.includes('Meetings (UI)') && !rowNames.some((n) => n === 'Meetings (RBAC)' || n === 'Companies (RBAC)'), 'self-test 3: a module with only a UI spec has only its UI row; one with both has both', rowNames.join(', '));
check(rowNames.indexOf('Leads (UI)') + 1 === rowNames.indexOf('Leads (RBAC)') && rowNames.indexOf('Leads (RBAC)') + 1 === rowNames.indexOf('Leads — Field Limits (UI)'), 'self-test 3: sorted by module name then UI before RBAC, "Leads — Field Limits" next to "Leads"', rowNames.join(', '));
check(countsProblems(['ui/a/a.spec.ts', 'ui/b/b.spec.ts'], ['ui/a/a.spec.ts', 'ui/b/b.spec.ts']).length === 0, 'self-test 4: matching counts have no problem');
const cp = countsProblems(['ui/a/a.spec.ts', 'ui/new/new.spec.ts'], ['ui/a/a.spec.ts', 'ui/gone/gone.spec.ts']);
check(cp.length === 2 && cp.some((m) => m.startsWith('ui/new/new.spec.ts is on the disk')) && cp.some((m) => m.startsWith('ui/gone/gone.spec.ts is in config')), 'self-test 4: a spec missing from the counts, and a count with no spec, are both reported', cp.join('; '));
check(srcModuleProblems(['leads'], ['ui/leads/leads.spec.ts'], {}).length === 0, 'self-test 5: a src module with its own spec folder is fine');
check(srcModuleProblems(['orphan'], ['ui/leads/leads.spec.ts'], { 'ui/leads/leads.spec.ts': "import { X } from '../../src/modules/leads/X';" }).length === 1, 'self-test 5: a src module with no spec and no importer is reported');
check(srcModuleProblems(['shared'], ['ui/leads/leads.spec.ts'], { 'ui/leads/leads.spec.ts': "import { S } from '../../src/modules/shared/S';" }).length === 0, 'self-test 5: a shared page object that a spec imports is fine (no exemption list)');

// ── the "not in this run" rows, per side ──
const sidesOf = (fs: string[]): Set<string> => new Set(groupSpecModules(fs, dirs).flatMap((m) => [...new Set(m.files.map((f) => `${m.name} (${side(f)})`))]));
const allSides = [...sidesOf(files)];
const ranFiles = okFiles.filter((f) => /leads\/|rbac\/leads/.test(f));
const complete = { expected: 4, reported: 4 };
const ran = sidesOf(ranFiles);
const wantAbsent = allSides.filter((n) => !ran.has(n)).sort(rowSort);
// the run's own files, but the disk's modules and sides decide the absent rows
const withRows = render(ranFiles, { baseline: true, completeness: complete });
const absent = notInRunNames(withRows);
check([...absent].sort(rowSort).join('|') === wantAbsent.join('|') && absent.length > 0, `empty-module row: a complete, unscoped run with a baseline shows the ${wantAbsent.length} module sides found on the disk and not in the run`, `${absent.join(', ')} vs ${wantAbsent.join(', ')}`);
check((allModulesTable(withRows) ?? []).map((r) => r.name).sort(rowSort).join('|') === [...ran].sort(rowSort).join('|'), 'empty-module row: the rows that ran are unchanged and the muted rows are not counted as run rows');
check(moduleTableLayoutViolations(withRows).length === 0, 'empty-module row: the muted rows keep the reference layout and the module-then-side order', moduleTableLayoutViolations(withRows).join('; '));
check(modulesCountViolations(withRows, ranFiles.length).length === 0, 'empty-module row: the totals line says "N tests, M modules, R rows, K not in this run" and the Modules tile counts the modules that ran', modulesCountViolations(withRows, ranFiles.length).join('; '));
check(/not in this run/.test(withRows) && !absent.some((n) => ran.has(n)), 'empty-module row: a module side that ran never gets a muted row');
check(absent.every((n) => { const sp = splitRowName(n); return modules.some((m) => m.name === sp.module && m.sides.includes(sp.side as 'UI' | 'RBAC')); }), 'empty-module row: no muted row for a side that does not exist on the disk', absent.join(', '));
const uiOnly = render(['ui/leads/leads.spec.ts'], { baseline: true, completeness: complete });
const uiOnlyAbsent = notInRunNames(uiOnly);
check(uiOnlyAbsent.includes('Leads (RBAC)') && !uiOnlyAbsent.includes('Leads (UI)'), 'empty-module row: a run that ran Leads UI but not Leads RBAC shows the muted Leads (RBAC) row only', uiOnlyAbsent.join(', '));
const oneSided = modules.filter((m) => m.sides.length === 1);
check(oneSided.length > 0 && oneSided.every((m) => uiOnlyAbsent.includes(`${m.name} (${m.sides[0]})`) && !uiOnlyAbsent.includes(`${m.name} (${m.sides[0] === 'UI' ? 'RBAC' : 'UI'})`)), `empty-module row: a module with only one side on the disk (${oneSided.map((m) => `${m.name}: ${m.sides[0]}`).join(', ')}) gets only that side's muted row`);
check(notInRunNames(render(ranFiles, { baseline: true })).length === 0, 'empty-module row: no completeness file (unknown) shows none');
check(notInRunNames(render(ranFiles, { completeness: complete })).length === 0, 'empty-module row: no baseline shows none');
check(notInRunNames(render(ranFiles, { baseline: true, completeness: { expected: 4, reported: 4, scoped: 'TEST_GREP=leads' } })).length === 0, 'empty-module row: a scoped run shows none (unchanged)');
check(notInRunNames(render(ranFiles, { baseline: true, completeness: { expected: 4, reported: 3 } })).length === 0, 'empty-module row: an incomplete run shows none (unchanged)');

process.stdout.write(failed === 0 ? `check:modules — all ${total} checks pass\n` : `check:modules — ${failed} of ${total} FAILED\n`);
process.exit(failed === 0 ? 0 : 1);
