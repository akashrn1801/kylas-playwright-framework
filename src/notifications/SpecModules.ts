import * as fs from 'fs';
import * as path from 'path';
import { deriveModuleFromFile, moduleDirNames } from './ReportParser';

/**
 * The modules the spec files on disk belong to: the single source for "which modules exist" (2026-12-08). Nothing here is a list of module names; every name
 * comes from a spec path through deriveModuleFromFile(), the same function that names the modules of a run's report. Used by the email's
 * "not in this run" rows and by `npm run check:modules`.
 */
export interface SpecModule {
  /** The Module Analytics display name ("Leads", "Leads — Field Limits"). */
  name: string;
  sides: Array<'UI' | 'RBAC'>;
  /** Spec paths relative to tests/ ("ui/leads/leads.spec.ts"), sorted. */
  files: string[];
}

export function defaultTestsRoot(): string {
  return path.join(__dirname, '..', '..', 'tests');
}

/** Every `*.spec.ts` under tests/ui and tests/rbac, relative to tests/ with forward slashes, sorted. Unreadable root: []. */
export function listSpecFiles(testsRoot: string = defaultTestsRoot()): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.spec\.ts$/.test(e.name)) out.push(path.relative(testsRoot, full).split(path.sep).join('/'));
    }
  };
  for (const side of ['ui', 'rbac']) walk(path.join(testsRoot, side));
  return out.sort();
}

/** Spec paths grouped by module display name, sorted by name. Pure: the paths are the input. */
export function groupSpecModules(files: string[], dirs?: string[]): SpecModule[] {
  const byName = new Map<string, SpecModule>();
  for (const file of files) {
    const { name, type } = deriveModuleFromFile(file, dirs);
    if (type === 'Other') continue;
    const m = byName.get(name) ?? { name, sides: [], files: [] };
    if (!m.sides.includes(type)) m.sides.push(type);
    m.files.push(file);
    byName.set(name, m);
  }
  return [...byName.values()].map((m) => ({ ...m, files: [...m.files].sort() })).sort((a, b) => a.name.localeCompare(b.name));
}

export function listSpecModules(testsRoot: string = defaultTestsRoot()): SpecModule[] {
  return groupSpecModules(listSpecFiles(testsRoot), moduleDirNames(testsRoot));
}
