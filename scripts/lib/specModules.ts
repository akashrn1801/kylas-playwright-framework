/**
 * The analysis behind `npm run check:modules` (2026-12-08). Everything is derived from the spec files and folders on the disk (or from the lists a test passes
 * in); there is no list of module names in this file. The reader lives in src/notifications/SpecModules.ts because the email's "not in this run" rows use it
 * at run time too.
 */
import * as fs from 'fs';
import * as path from 'path';
import { deriveModuleFromFile, resolveFieldLimitEntity } from '../../src/notifications/ReportParser';

export { SpecModule, defaultTestsRoot, groupSpecModules, listSpecFiles, listSpecModules } from '../../src/notifications/SpecModules';

const SPEC_SUFFIX = /\.(rbac\.)?spec\.ts$/;

/** `lead` for tests/ui/formFields/leadFieldLimits.spec.ts; null for any other file. */
export function fieldLimitEntity(file: string): string | null {
  const m = /^(?:tests\/)?(?:ui|rbac)\/formFields\/([^/]+)$/.exec(file);
  return m ? m[1].replace(SPEC_SUFFIX, '').replace(/(FieldLimits|FormFields)$/i, '') : null;
}

/** What a file's module is built from: its folder (or file stem for a spec directly in tests/rbac), or the Field-Limit entity as written in the file name. */
export function sourceKey(file: string): string {
  const side = /^(?:tests\/)?(ui|rbac)\//.exec(file)?.[1] ?? 'other';
  const entity = fieldLimitEntity(file);
  if (entity !== null) return `${side}:field-limits:${entity}`;
  const seg = /^(?:tests\/)?(?:ui|rbac)\/(?:setup\/)?([^/]+)/.exec(file)?.[1] ?? file;
  return `${side}:${seg.replace(SPEC_SUFFIX, '')}`;
}

/** Check 1: every spec file gets a module name, and a Field-Limit entity matches a module folder. */
export function nameProblems(files: string[], dirs: string[]): string[] {
  const out: string[] = [];
  for (const file of files) {
    const { name, type } = deriveModuleFromFile(file, dirs);
    if (type === 'Other' || name.toLowerCase() === 'other') out.push(`${file}: no module name can be derived (a spec must live in tests/ui/<module>/ or tests/rbac/)`);
    const entity = fieldLimitEntity(file);
    if (entity !== null && resolveFieldLimitEntity(entity, dirs) === null) {
      const e = entity.toLowerCase();
      const tried = [e, `${e}s`, ...(e.endsWith('y') ? [`${e.slice(0, -1)}ies`] : [])];
      out.push(`${file}: the Field-Limit entity "${entity}" matches no module folder (tried ${tried.join(', ')}; folders: ${[...dirs].sort().join(', ')}): add that folder or rename the file`);
    }
  }
  return out;
}

/** Check 2: one (side, module name) is built from one source; two folders or files that collapse into one row are reported. */
export function collapseProblems(files: string[], dirs: string[]): string[] {
  const groups = new Map<string, { name: string; side: string; sources: Map<string, string[]> }>();
  for (const file of files) {
    const { name, type } = deriveModuleFromFile(file, dirs);
    if (type === 'Other') continue;
    const g = groups.get(`${type}:${name}`) ?? { name, side: type, sources: new Map() };
    const key = sourceKey(file);
    g.sources.set(key, [...(g.sources.get(key) ?? []), file]);
    groups.set(`${type}:${name}`, g);
  }
  const out: string[] = [];
  for (const g of groups.values()) {
    if (g.sources.size > 1) out.push(`"${g.name}" (${g.side}) is built from ${g.sources.size} different sources and shows as ONE row: ${[...g.sources.values()].map((f) => f[0]).join(' and ')}`);
  }
  return out;
}

/** Check 4: the generated per-file counts (config/expected-test-counts.json) name exactly the spec files on the disk. */
export function countsProblems(files: string[], perFileKeys: string[]): string[] {
  const disk = new Set(files);
  const counted = new Set(perFileKeys);
  return [
    ...files.filter((f) => !counted.has(f)).map((f) => `${f} is on the disk but not in config/expected-test-counts.json (npm run generate:test-counts)`),
    ...perFileKeys.filter((f) => !disk.has(f)).map((f) => `${f} is in config/expected-test-counts.json but not on the disk (npm run generate:test-counts)`),
  ];
}

/** The folders directly under src/modules that hold a TypeScript file. */
export function listSrcModuleDirs(srcModulesRoot: string = path.join(__dirname, '..', '..', 'src', 'modules')): string[] {
  try {
    return fs.readdirSync(srcModulesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.readdirSync(path.join(srcModulesRoot, e.name)).some((f) => f.endsWith('.ts')))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Check 5: a src/modules/<m> folder has a spec of its own (tests/ui/<m>, tests/rbac/<m> or tests/rbac/<m>.rbac.spec.ts, found in `specFiles`), or, for a
 * shared page object, at least one spec file imports it (`importers`: spec path -> its text). No exemption list: both facts come from the disk.
 */
export function srcModuleProblems(srcDirs: string[], specFiles: string[], importers: Record<string, string>): string[] {
  const own = new Set<string>();
  for (const f of specFiles) {
    const seg = /^(?:tests\/)?(?:ui|rbac)\/(?:setup\/)?([^/]+)/.exec(f)?.[1];
    if (seg) own.add(seg.replace(SPEC_SUFFIX, ''));
    if (/^(?:tests\/)?(?:ui|rbac)\/setup\//.test(f)) own.add('setup'); // src/modules/setup groups the Setup pages' page objects, like the tests folder
  }
  return srcDirs
    .filter((d) => !own.has(d) && !Object.values(importers).some((text) => text.includes(`modules/${d}/`)))
    .map((d) => `src/modules/${d} has no spec of its own (tests/ui/${d}/ or tests/rbac/${d}) and no spec imports it: its tests would never show in the report`);
}

/** The text of every spec file, for the importer search of check 5. */
export function readSpecTexts(files: string[], testsRoot: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    try {
      out[f] = fs.readFileSync(path.join(testsRoot, f), 'utf-8');
    } catch {
      out[f] = '';
    }
  }
  return out;
}
