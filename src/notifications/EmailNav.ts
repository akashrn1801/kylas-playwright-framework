/**
 * In-email navigation (2026-12-09): the anchors every link in the email points at, in one place so a target and the link to it cannot drift apart.
 *
 * - Ids are built here only: `modKey()` for a module row's groups, `testAnchor()` for one test. A module key ends in a short hash of the full name, so
 *   names that slug alike (or are cut at the same length) never share an id; a test's id is its module side plus a hash of its file and title, which is
 *   what `check:email-links` reads to count the cards behind a chip.
 * - Outlook desktop (the Word engine) ignores `id` on a div or a cell and honours `<a name>`; so every target is an empty `<a id name>` as well.
 */
import { createHash } from 'crypto';
import { deriveModuleFromFile } from './ReportParser';

const hash = (s: string, n = 4): string => createHash('sha1').update(s).digest('hex').slice(0, n);
const slug = (s: string, max: number): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, max)
    .replace(/-$/, '');

export type Side = 'UI' | 'RBAC' | 'Other';

/** The key of a module name ("Leads — Field Limits" -> "leads-field-limits-1a2b3"): the hash keeps names that slug alike apart. */
export function modKey(name: string): string {
  return `${slug(name, 4)}-${hash(name)}`;
}

const sideKey = (side: string): string => (side === 'UI' ? 'u' : side === 'RBAC' ? 'r' : 'o');

/** The key of one module side ("leads-1a2b-u"), the unit of a chip: its UI or RBAC half. */
export function modSideKey(name: string, side: string): string {
  return `${modKey(name)}-${sideKey(side)}`;
}

/** The id of one test: `t-<module side key>-<hash of file and title>`. Same test, same id, whichever list shows it; the module side in front is what check:email-links counts by. */
export function testAnchor(file: string, title: string): string {
  const { name, type } = deriveModuleFromFile(file);
  return `t-${modSideKey(name, type)}-${hash(`${file}\n${title}`, 5)}`;
}

/** An empty target that works in Outlook desktop (name) and everywhere else (id). */
export function target(id: string): string {
  return `<a id="${id}" name="${id}"></a>`;
}

export const SECTION = {
  top: 'top',
  modules: 'section-module-analytics',
  /** A short alias of the Module Analytics anchor: every card and section carries a link back to it, so the shorter the cheaper. */
  modulesShort: 'ma',
} as const;
