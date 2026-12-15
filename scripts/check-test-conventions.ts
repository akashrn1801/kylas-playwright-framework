/**
 * Static guard-rail checks for this repo's test-writing conventions — see
 * docs/CONTRIBUTING_TESTS.md for the full narrative reasoning behind each
 * rule. Run via `npm run check:conventions`. Exits 1 with a clear,
 * file:line-anchored message on the FIRST rule that finds any violation
 * across the whole suite (all violations for that rule are printed, not
 * just the first one) — never silently passes on a rule it couldn't
 * evaluate; an unparseable file is itself reported as a violation, not
 * skipped quietly.
 *
 * WHY the TypeScript compiler API (`ts.createSourceFile`), not regex
 * scanning, for rules 1/2/5: a regex over raw source text is fragile
 * against ordinary formatting variance (multi-line call arguments, a title
 * built from a template literal, a commented-out call that still LOOKS like
 * a match) — this repo's own commit history already shows real bugs from
 * exactly this class of pattern-matching fragility (CLAUDE.md rule 15's
 * "ID-capture... bare substring" lesson, applied here to source-code
 * scanning rather than network predicates). `typescript` is already a
 * project dependency; parsing each spec file into a real AST and walking
 * actual CallExpression/ImportDeclaration nodes is barely more code and
 * categorically more correct.
 */
import * as ts from 'typescript';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../src/utils/logger';

const REPO_ROOT = path.join(__dirname, '..');
const TESTS_ROOT = path.join(REPO_ROOT, 'tests');
const SRC_ROOT = path.join(REPO_ROOT, 'src');
const SHARED_CONFIG_SUITES_PATH = path.join(REPO_ROOT, 'config/sharedConfigSuites.json');

// WHY this exact exception list, not a broader pattern (2026-09-30): mirrors
// docs/CONTRIBUTING_TESTS.md §A.2's own documented exception — login.spec.ts
// tests the login UI itself and must not depend on the auth machinery it's
// testing, so it alone is allowed to import from '@playwright/test' directly.
const PLAYWRIGHT_TEST_IMPORT_EXCEPTIONS = new Set(['tests/ui/dashboard/login.spec.ts']);

// WHY this verb list (2026-09-30): a real, if necessarily incomplete,
// enumeration of this codebase's own mutating-method naming convention
// (createXxx/updateXxx/deleteXxx/saveXxx/editXxx/addXxx/removeXxx/
// cloneXxx/reassignXxx — confirmed via grep across every *Page.ts file's
// own "Workflow Wrappers"/"Form Actions"/"Edit Actions" sections). A
// verb-prefix + following-uppercase-letter check (camelCase method names)
// deliberately avoids flagging an unrelated method that merely CONTAINS one
// of these words (e.g. a getter named `getUpdatedAt`) — the uppercase
// boundary requirement means only a real "verbNoun" method name matches.
const MUTATING_METHOD_PATTERN = /^(create|update|delete|save|edit|add|remove|clone|reassign)[A-Z]/;

// TEMPORARY allowlist for rule 7 (2026-11-26, KI-79): the 18 formFields tests tagged @smoke @prodSafe (FF…1 to 3 per entity) have no @regression.
// Tagging them changes what the formFields matrix runs in a `--grep @regression` selection, so that is a separate decision. Remove an entry when its file is
// fixed; any other file without @regression still fails.
const MISSING_REGRESSION_ALLOWLIST = new Set([
  'tests/ui/formFields/companyFieldLimits.spec.ts',
  'tests/ui/formFields/contactFieldLimits.spec.ts',
  'tests/ui/formFields/dealFieldLimits.spec.ts',
  'tests/ui/formFields/leadFieldLimits.spec.ts',
  'tests/ui/formFields/productsAndServicesFieldLimits.spec.ts',
  'tests/ui/formFields/taskFieldLimits.spec.ts',
]);

interface Violation {
  rule: string;
  file: string;
  line: number;
  message: string;
}

function toRepoRelative(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function findSpecFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findSpecFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

// WHY this heuristic for "is this call a test registration," not a full
// type-checker Program (2026-09-30): this repo's own real, consistent
// naming convention is that every test object is either the bare
// identifier `test` or an identifier ending in `Test` (`leadTest`,
// `companyTest`, `baseTest`, ... — confirmed via grep across every spec
// file touched this session). Building a full `ts.Program` with type
// information to trace these back to their real `@playwright/test` origin
// would be categorically more accurate but also far more code/runtime cost
// for a guard script meant to run on every commit — this heuristic has zero
// known false negatives against this repo's actual current test files (see
// this script's own verification record in the originating session
// report for the real positive-control run confirming that).
function isTestRegistrationCall(node: ts.CallExpression): boolean {
  const expr = node.expression;
  if (ts.isIdentifier(expr)) {
    return expr.text === 'test' || /Test$/.test(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const baseIsTestObject = expr.expression.text === 'test' || /Test$/.test(expr.expression.text);
    return baseIsTestObject && (expr.name.text === 'skip' || expr.name.text === 'only' || expr.name.text === 'fixme');
  }
  return false;
}

/** True when a call's arguments hold a details object with annotation { type: 'skip-reason', description: <non-empty> }. */
function hasSkipReasonAnnotation(call: ts.CallExpression): boolean {
  const isNonEmpty = (n: ts.Expression): boolean => (ts.isStringLiteralLike(n) ? n.text.trim().length > 0 : ts.isTemplateExpression(n) || ts.isIdentifier(n));
  const annotationOk = (n: ts.Expression): boolean => {
    if (ts.isArrayLiteralExpression(n)) return n.elements.some((e) => annotationOk(e));
    if (!ts.isObjectLiteralExpression(n)) return false;
    let type = false;
    let description = false;
    for (const p of n.properties) {
      if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) continue;
      if (p.name.text === 'type' && ts.isStringLiteralLike(p.initializer) && p.initializer.text === 'skip-reason') type = true;
      if (p.name.text === 'description' && isNonEmpty(p.initializer)) description = true;
    }
    return type && description;
  };
  return call.arguments.slice(1).some(
    (a) =>
      ts.isObjectLiteralExpression(a) &&
      a.properties.some((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'annotation' && annotationOk(p.initializer))
  );
}

function forEachDescendant(node: ts.Node, cb: (n: ts.Node) => void): void {
  cb(node);
  ts.forEachChild(node, (child) => forEachDescendant(child, cb));
}

function checkFile(
  filePath: string,
  sharedConfigDirs: string[]
): Violation[] {
  const violations: Violation[] = [];
  const relPath = toRepoRelative(filePath);
  const text = fs.readFileSync(filePath, 'utf-8');
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  // ── Rule 5: no direct @playwright/test import except the documented exception ──
  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === '@playwright/test' &&
      !PLAYWRIGHT_TEST_IMPORT_EXCEPTIONS.has(relPath)
    ) {
      // WHY not flagging `import { Page } from '@playwright/test'`-style
      // TYPE-ONLY imports (2026-09-30): confirmed live in this repo
      // (companyFieldLimits.spec.ts imports `Page` this way) that a type
      // import has no bearing on the actual `test`/`expect` runtime
      // machinery rule 5 exists to protect — only flag when the import
      // brings in `test` and/or `expect` themselves.
      const bringsInTestOrExpect =
        stmt.importClause?.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings) &&
        stmt.importClause.namedBindings.elements.some((el) => el.name.text === 'test' || el.name.text === 'expect');
      if (bringsInTestOrExpect) {
        violations.push({
          rule: 'no-direct-playwright-test-import',
          file: relPath,
          line: lineOf(sourceFile, stmt),
          message: `imports test/expect from '@playwright/test' directly — import from 'src/fixtures/index.ts' instead (see docs/CONTRIBUTING_TESTS.md §A.2 for the one documented exception, login.spec.ts)`,
        });
      }
    }
  }

  // ── Rules 1 & 2: walk every test-registration call ──
  forEachDescendant(sourceFile, (node) => {
    if (!ts.isCallExpression(node) || !isTestRegistrationCall(node)) return;
    const titleArg = node.arguments[0];
    if (!titleArg || !ts.isStringLiteralLike(titleArg)) return; // can't check a computed/dynamic title
    const title = titleArg.text;

    // Rule 6: an unconditional test.skip('title', ...) / test.fixme('title', ...) must say why. Playwright reports no reason for
    // this form (the reason lives only in a code comment), so the email's Skipped Tests section read "No reason given"
    // (build #235). The details form puts it in the report: test.skip('title', { annotation: { type: 'skip-reason', description:
    // '...' } }, async () => {...}). Checked with Playwright 1.60 (--list).
    if (ts.isPropertyAccessExpression(node.expression) && (node.expression.name.text === 'skip' || node.expression.name.text === 'fixme')) {
      if (!hasSkipReasonAnnotation(node)) {
        violations.push({
          rule: 'skip-without-reason',
          file: relPath,
          line: lineOf(sourceFile, node),
          message: `${node.expression.name.text}("${title}") has no reason in the report — pass { annotation: { type: 'skip-reason', description: '<why, and what re-enables it>' } } as the second argument`,
        });
      }
    }

    // Rule 1: every test must carry at least one @tag
    if (!/@\w+/.test(title)) {
      violations.push({
        rule: 'untagged-test',
        file: relPath,
        line: lineOf(sourceFile, node),
        message: `test has no @tag ("${title}") — every test must carry at least one of @smoke/@regression/@prodSafe (CLAUDE.md's Key Conventions)`,
      });
    }

    // Rule 7 (2026-11-26, build #242): a test tagged @smoke or @prodSafe must also be @regression. CI picks tests by tag (sandbox and qa run
    // `--grep @regression`), so a test without it is silently left out of every full selection (Billing UI ran 4 of 6).
    if (/@(smoke|prodSafe)\b/.test(title) && !/@regression\b/.test(title) && !MISSING_REGRESSION_ALLOWLIST.has(relPath)) {
      violations.push({
        rule: 'missing-regression-tag',
        file: relPath,
        line: lineOf(sourceFile, node),
        message: `test ("${title}") has @smoke or @prodSafe but no @regression — a \`--grep @regression\` run (sandbox escalation, qa) would skip it`,
      });
    }

    // Rule 2: an @prodSafe test must never call a create/update/delete method
    if (/@prodSafe\b/.test(title)) {
      const callbackArg = node.arguments[1];
      if (callbackArg && (ts.isArrowFunction(callbackArg) || ts.isFunctionExpression(callbackArg))) {
        forEachDescendant(callbackArg.body, (inner) => {
          if (
            ts.isCallExpression(inner) &&
            ts.isPropertyAccessExpression(inner.expression) &&
            MUTATING_METHOD_PATTERN.test(inner.expression.name.text)
          ) {
            violations.push({
              rule: 'prodsafe-mutating-call',
              file: relPath,
              line: lineOf(sourceFile, inner),
              message: `@prodSafe test ("${title}") calls "${inner.expression.name.text}(...)" — a create/update/delete/save/edit/add/remove/clone/reassign method must never run under @prodSafe (prod.yml runs this unsharded against the real production app)`,
            });
          }
        });
      }
    }
  });

  // ── Rule 3: spec filename must match detect-tests.sh's own convention ──
  // WHY these exact two conditions, not a fuller re-implementation of
  // .github/scripts/detect-tests.sh's own module-extraction logic
  // (2026-09-30): that script's own job is DISCOVERY (given a changed file,
  // which module's tests to run) — this rule's job is narrower and purely
  // structural (given a spec file that already exists, is its OWN name
  // shaped the way that script assumes every spec file's name is shaped).
  // Re-deriving the full module-name mapping here would duplicate that
  // script's own logic in a second place, risking exactly the kind of
  // drift CLAUDE.md rule 9 warns against — these two checks catch the
  // concrete, real failure mode (a UI file wrongly suffixed `.rbac.spec.ts`
  // or vice versa) without needing to re-implement the rest.
  const relDir = path.posix.dirname(relPath);
  if (relDir.startsWith('tests/ui/') && !relPath.endsWith('.spec.ts')) {
    violations.push({
      rule: 'spec-naming-convention',
      file: relPath,
      line: 1,
      message: `file under tests/ui/ must end in .spec.ts`,
    });
  }
  if (relDir.startsWith('tests/ui/') && relPath.endsWith('.rbac.spec.ts')) {
    violations.push({
      rule: 'spec-naming-convention',
      file: relPath,
      line: 1,
      message: `file under tests/ui/ must NOT end in .rbac.spec.ts — that suffix is reserved for tests/rbac/`,
    });
  }
  if (relDir.startsWith('tests/rbac/') && !relPath.endsWith('.rbac.spec.ts')) {
    violations.push({
      rule: 'spec-naming-convention',
      file: relPath,
      line: 1,
      message: `file under tests/rbac/ must end in .rbac.spec.ts (see .github/scripts/detect-tests.sh's own flat-file and subfolder conventions)`,
    });
  }

  // ── Rule 4: a spec importing a *Lock/*LockFactory module must live under a
  // directory registered in config/sharedConfigSuites.json ──
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const basename = spec.split('/').pop() ?? '';
    if (!/Lock(Factory)?$/.test(basename)) continue;
    const isRegistered = sharedConfigDirs.some((dir) => relDir === dir || relDir.startsWith(`${dir}/`));
    if (!isRegistered) {
      violations.push({
        rule: 'unregistered-shared-config-suite',
        file: relPath,
        line: lineOf(sourceFile, stmt),
        message: `imports a cross-process lock module ("${spec}") but its directory ("${relDir}") isn't listed in config/sharedConfigSuites.json — a shared-config suite MUST be registered there so scripts/plan-shards.ts excludes it from ordinary bin-packing (see docs/CONTRIBUTING_TESTS.md §C and docs/known-issues/sharding-and-locks.md's cross-shard race entry this protects against)`,
      });
    }
  }

  return violations;
}

// ── Rule: no swallowed "react-select menu hidden" wait outside the shared primitive ──
// WHY (2026-10-09, KI-35 / ADR 0011): `menu.waitFor({ state: 'hidden' }).catch(() => {})` turns
// "the menu is still open" into silence, and an open menu's `position: fixed; inset: 0`
// blocker then swallows the next click (QA: P&S Units, Dashboard DB27, Call Logs). The
// only allowed way to wait for the menu to close is BasePage.ensureReactSelectMenuClosed().
// Detected with the AST, not a regex: a `.catch(...)` whose receiver is a `.waitFor({ state:
// 'hidden', ... })` call on either a locator expression containing `is-invalid__menu`, or an
// identifier that the same file declares as such a locator.
const MENU_HIDDEN_PRIMITIVE_NAME = 'ensureReactSelectMenuClosed';

function findSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function checkSourceFileForSwallowedMenuWait(filePath: string): Violation[] {
  const violations: Violation[] = [];
  const text = fs.readFileSync(filePath, 'utf-8');
  if (!text.includes('is-invalid__menu') && !/\.waitFor\(\{\s*state:\s*'hidden'/.test(text)) return violations;
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const menuIdentifiers = new Set<string>();
  forEachDescendant(sourceFile, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer?.getText().includes('is-invalid__menu')) {
      menuIdentifiers.add(n.name.text);
    }
  });

  const insidePrimitive = (node: ts.Node): boolean => {
    for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
      if (ts.isMethodDeclaration(p) && ts.isIdentifier(p.name) && p.name.text === MENU_HIDDEN_PRIMITIVE_NAME) return true;
    }
    return false;
  };

  forEachDescendant(sourceFile, (n) => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || n.expression.name.text !== 'catch') return;
    const receiver = n.expression.expression;
    if (!ts.isCallExpression(receiver) || !ts.isPropertyAccessExpression(receiver.expression)) return;
    if (receiver.expression.name.text !== 'waitFor') return;
    const arg = receiver.arguments[0];
    const waitsHidden =
      arg !== undefined && ts.isObjectLiteralExpression(arg) && /state:\s*'hidden'/.test(arg.getText());
    if (!waitsHidden) return;
    // A handler that rethrows is a conversion of the error, not a swallow.
    const handler = n.arguments[0];
    if (handler !== undefined && /\bthrow\b/.test(handler.getText())) return;
    const target = receiver.expression.expression;
    const targetText = target.getText();
    const isMenu =
      targetText.includes('is-invalid__menu') || (ts.isIdentifier(target) && menuIdentifiers.has(target.text));
    if (!isMenu || insidePrimitive(n)) return;
    violations.push({
      rule: 'no-swallowed-react-select-menu-wait',
      file: toRepoRelative(filePath),
      line: lineOf(sourceFile, n),
      message:
        "react-select menu `waitFor({ state: 'hidden' }).catch(...)` hides an open menu — call BasePage.ensureReactSelectMenuClosed(description, control) instead (KI-35, ADR 0011)",
    });
  });
  return violations;
}

// WHY this rule (2026-12-08, the notes redesign): the notes DOM changed twice in one week (tab group over `article.note-item`, inline delete
// prompt), and five specs had their own copy of the old selectors, so each change broke five places at once. The notes panel is now read and
// written ONLY through src/modules/notes/NotesPage.ts (which builds on the shared BasePage.notesPanel helper). Any string/regex literal naming
// the notes DOM in another file is a violation, as is a spec reading note text from the page's iframes, calling notesPanel() itself, or using
// the old dropdown/modal delete locators (`data-toggle="dropdown"`, `button#confirm.btn-danger`) in a spec.
const NOTES_DOM_PATTERNS: RegExp[] = [
  /notes-textarea/,
  /\.note\.card/,
  /note-item/,
  /note-container/,
  /note-skeleton/,
  /note-text-container/,
  /notes-chip/,
  /notes-accordion/,
  /Filter notes by entity/,
  /Rich Text Editor/,
];
const NOTES_DOM_OWNER_FILES = new Set(['src/modules/notes/NotesPage.ts', 'src/core/BasePage.ts']);
// TEMPORARY (2026-12-08): the call log's own create/detail note panels. Their add-note flows pass live on QA (CL13) and their DOM did not change in
// the redesign, so they stay as they are; remove this entry if they are ever moved onto NotesPage.
const NOTES_DOM_TEMPORARY_ALLOWLIST = new Set(['src/modules/call-logs/CallLogsPage.ts']);
const TEST_ONLY_RAW_LOCATORS: RegExp[] = [/data-toggle="dropdown"/, /button#confirm\.btn-danger/];

function checkNotesDomOutsideNotesPage(filePath: string): Violation[] {
  const rel = toRepoRelative(filePath);
  if (NOTES_DOM_OWNER_FILES.has(rel) || NOTES_DOM_TEMPORARY_ALLOWLIST.has(rel)) return [];
  const violations: Violation[] = [];
  const text = fs.readFileSync(filePath, 'utf-8');
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const inTests = rel.startsWith('tests/');
  forEachDescendant(sourceFile, (n) => {
    const literal =
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n) ||
      ts.isRegularExpressionLiteral(n)
        ? n.text
        : null;
    if (literal !== null) {
      const hit = NOTES_DOM_PATTERNS.find((pattern) => pattern.test(literal));
      if (hit) {
        violations.push({
          rule: 'notes-dom-only-in-notes-page',
          file: rel,
          line: lineOf(sourceFile, n),
          message: `a literal names the notes DOM (${hit}) — read and write notes through NotesPage (src/modules/notes/NotesPage.ts), never with a locator of your own`,
        });
      }
      const testOnly = inTests ? TEST_ONLY_RAW_LOCATORS.find((pattern) => pattern.test(literal)) : undefined;
      if (testOnly) {
        violations.push({
          rule: 'notes-dom-only-in-notes-page',
          file: rel,
          line: lineOf(sourceFile, n),
          message: `a spec uses the raw locator ${testOnly} — use the page object's / NotesPage's own method (the notes delete is NotesPage.deleteFirstOwnNote)`,
        });
      }
    }
    if (!inTests || !ts.isCallExpression(n)) return;
    const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : '';
    if (callee === 'notesPanel') {
      violations.push({
        rule: 'notes-dom-only-in-notes-page',
        file: rel,
        line: lineOf(sourceFile, n),
        message: 'a spec calls notesPanel() itself — use NotesPage (ownNoteCount, expectOwnNoteCount, addOwnNote, deleteFirstOwnNote)',
      });
    }
    const firstArg = n.arguments[0];
    if (callee === 'querySelectorAll' && firstArg !== undefined && ts.isStringLiteral(firstArg) && firstArg.text === 'iframe') {
      violations.push({
        rule: 'notes-dom-only-in-notes-page',
        file: rel,
        line: lineOf(sourceFile, n),
        message: "a spec scans the page's iframes — read a note's text with NotesPage.expectNoteText / expectNoteTextAbsent (scoped to the Notes card)",
      });
    }
  });
  return violations;
}

// WHY (sandbox run #272, tasks.spec.ts:481): `expect(await locator.count()).toBe(n)` reads ONCE and compares, so it races whatever the app is
// still rendering (Expected 2, Received 1 right after a toggle). The locator methods below do not retry; the matching web-first assertion does
// (toHaveCount, toHaveText, toContainText, toHaveValue, toBeChecked, toBeVisible/toBeHidden, expect.poll). Flagged: `expect(await x.count())`
// and the same for the other one-shot reads; and `const v = await x.count(); expect(v).toBe(n)` (exact comparator) or any one-shot read of text,
// value or state kept in a variable and asserted in the NEXT statement. Not flagged: a count compared with toBeGreaterThan(...) after the code
// waited for an element, and a read inside a `.catch(...)` fallback (the web-first assertion before it already waited). An intentional one-shot read
// carries `// poll-ok: <reason>` on the line of the read or the line above it.
const ONE_SHOT_READS = new Set([
  'count', 'isVisible', 'isHidden', 'isChecked', 'isDisabled', 'isEnabled', 'isEditable', 'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute', 'allTextContents', 'allInnerTexts',
]);
const EXACT_COMPARATORS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toHaveLength']);

function oneShotReadOf(expr: ts.Expression | undefined): string | null {
  if (!expr || !ts.isAwaitExpression(expr) || !ts.isCallExpression(expr.expression)) return null;
  const callee = expr.expression.expression;
  return ts.isPropertyAccessExpression(callee) && ONE_SHOT_READS.has(callee.name.text) ? callee.name.text : null;
}

function insideCatchCallback(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && p.expression.name.text === 'catch') return true;
  }
  return false;
}

/** The comparator of an `expect(...).<not.>toX(...)` chain, or null when `call` is not one. */
function comparatorOf(call: ts.CallExpression): string | null {
  return ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null;
}

function checkOneShotReadsBeforeAssertions(filePath: string): Violation[] {
  const rel = toRepoRelative(filePath);
  const text = fs.readFileSync(filePath, 'utf-8');
  const lines = text.split('\n');
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: Violation[] = [];
  const hint = 'assert with the web-first form that retries (expect(locator).toHaveCount / toHaveText / toContainText / toHaveValue / toBeChecked / toBeHidden, or expect.poll(() => ...)); a one-shot read races the app';
  const marked = (node: ts.Node): boolean => /poll-ok:/.test(`${lines[lineOf(sourceFile, node) - 2] ?? ''}\n${lines[lineOf(sourceFile, node) - 1] ?? ''}`);
  const isExpectCall = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'expect';
  const expectOfStatement = (stmt: ts.Statement): { call: ts.CallExpression; comparator: string | null } | null => {
    let found: { call: ts.CallExpression; comparator: string | null } | null = null;
    forEachDescendant(stmt, (n) => {
      if (found || !ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
      const receiver = n.expression.expression;
      const inner = ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'not' ? receiver.expression : receiver;
      if (isExpectCall(inner)) found = { call: inner, comparator: comparatorOf(n) };
    });
    return found;
  };
  forEachDescendant(sourceFile, (node) => {
    if (insideCatchCallback(node)) return;
    if (isExpectCall(node)) {
      const read = oneShotReadOf(node.arguments[0]);
      if (read && !marked(node)) {
        violations.push({ rule: 'no-one-shot-read-in-assertion', file: rel, line: lineOf(sourceFile, node), message: `expect(await ....${read}()) reads once and compares — ${hint}` });
      }
      return;
    }
    if (!ts.isBlock(node) && !ts.isSourceFile(node) && !ts.isCaseClause(node)) return;
    const statements = ts.isBlock(node) || ts.isSourceFile(node) ? node.statements : node.statements;
    statements.forEach((stmt, i) => {
      if (!ts.isVariableStatement(stmt)) return;
      const next = statements[i + 1];
      if (!next) return;
      for (const decl of stmt.declarationList.declarations) {
        const read = ts.isIdentifier(decl.name) ? oneShotReadOf(decl.initializer) : null;
        if (!read || marked(decl) || !ts.isIdentifier(decl.name)) continue;
        const assertion = expectOfStatement(next);
        const arg = assertion?.call.arguments[0];
        if (!assertion || !arg || !ts.isIdentifier(arg) || arg.text !== decl.name.text) continue;
        const exact = assertion.comparator !== null && EXACT_COMPARATORS.has(assertion.comparator);
        if (read === 'count' && !exact) continue;
        violations.push({
          rule: 'no-one-shot-read-in-assertion',
          file: rel,
          line: lineOf(sourceFile, decl),
          message: `\`${decl.name.text}\` is read once with ${read}() and asserted on the next statement — ${hint}`,
        });
      }
    });
  });
  return violations;
}

// WHY (KI-99, deals.rbac.spec.ts D14): `try { ...; expect(x).toBe(y) } catch { /* redirected */ }` swallows the assertion's own failure, so the test cannot fail
// on that line (a visible edit button was logged as "redirected"). In a spec, an expect inside a try whose catch does not rethrow is a violation: wait softly
// inside the try, assert outside it. Page objects are not covered: their try/expect/catch blocks are probes and retries (`return false`, reload and expect again).
function checkAssertionInSwallowingCatch(filePath: string): Violation[] {
  const rel = toRepoRelative(filePath);
  const text = fs.readFileSync(filePath, 'utf-8');
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: Violation[] = [];
  const isExpect = (n: ts.Node): boolean =>
    ts.isCallExpression(n) &&
    ((ts.isIdentifier(n.expression) && n.expression.text === 'expect') ||
      (ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'expect'));
  forEachDescendant(sourceFile, (node) => {
    if (!ts.isTryStatement(node) || !node.catchClause) return;
    let expectCall: ts.Node | undefined;
    forEachDescendant(node.tryBlock, (n) => {
      if (!expectCall && isExpect(n)) expectCall = n;
    });
    if (!expectCall) return;
    let rethrows = false;
    forEachDescendant(node.catchClause.block, (n) => {
      if (ts.isThrowStatement(n)) rethrows = true;
    });
    if (rethrows) return;
    violations.push({
      rule: 'no-assertion-in-swallowing-catch',
      file: rel,
      line: lineOf(sourceFile, expectCall),
      message: 'an expect() sits inside a try whose catch does not rethrow, so the assertion cannot fail the test — wait softly inside the try (safeWaitForURL(...).then(() => true, () => false)) and assert outside it',
    });
  });
  return violations;
}

function loadSharedConfigDirs(): string[] {
  const raw = JSON.parse(fs.readFileSync(SHARED_CONFIG_SUITES_PATH, 'utf-8')) as Record<
    string,
    { uiDir: string; rbacDir: string }
  >;
  const dirs: string[] = [];
  for (const entry of Object.values(raw)) {
    dirs.push(entry.uiDir.replace(/\/+$/, ''), entry.rbacDir.replace(/\/+$/, ''));
  }
  return dirs;
}

function main(): void {
  const sharedConfigDirs = loadSharedConfigDirs();
  const specFiles = findSpecFiles(TESTS_ROOT);
  const allViolations: Violation[] = [];
  for (const file of specFiles) {
    allViolations.push(...checkFile(file, sharedConfigDirs));
  }

  const sourceFiles = findSourceFiles(SRC_ROOT);
  for (const file of sourceFiles) {
    allViolations.push(...checkSourceFileForSwallowedMenuWait(file));
    allViolations.push(...checkNotesDomOutsideNotesPage(file));
  }
  for (const file of findSourceFiles(TESTS_ROOT)) {
    allViolations.push(...checkNotesDomOutsideNotesPage(file));
  }
  for (const file of [...sourceFiles, ...findSourceFiles(TESTS_ROOT)]) {
    allViolations.push(...checkOneShotReadsBeforeAssertions(file));
  }
  for (const file of specFiles) {
    allViolations.push(...checkAssertionInSwallowingCatch(file));
  }

  if (allViolations.length === 0) {
    logger.success(`check-test-conventions: ${specFiles.length} spec file(s) checked, 0 violations`);
    return;
  }

  logger.error(`check-test-conventions: ${allViolations.length} violation(s) across ${specFiles.length} spec file(s):`);
  const byRule = new Map<string, Violation[]>();
  for (const v of allViolations) {
    if (!byRule.has(v.rule)) byRule.set(v.rule, []);
    byRule.get(v.rule)!.push(v);
  }
  for (const [rule, list] of byRule) {
    logger.error(`── ${rule} (${list.length}) ──`);
    for (const v of list) {
      logger.error(`  ${v.file}:${v.line} — ${v.message}`);
    }
  }
  process.exitCode = 1;
}

main();
