import { Locator, Page, Route, expect } from '@playwright/test';
import { BasePage } from '../../core/BasePage';
import { config } from '../../../config/config';
import { logger } from '../../utils/logger';

// WHY this module (2026-12-07, manifest group D): the notes redesign on QA made a parent's Notes card a tab group and a child's notes a
// collapsed accordion (see the "Notes redesign" entry in docs/known-issues/watch-items.md for the full structure and the callers of the
// shared helpers in BasePage). Everything below was seen live on QA the same day; nothing here asserts behaviour that was not.

export type NotesParent = 'lead' | 'company';
export type NotesChild = 'task' | 'meeting' | 'call log';

// the parent's details route and the API collection whose `GET /v1/<api>/<id>` is the entity's own data
const PARENT_ROUTES: Record<NotesParent, { details: string; api: string }> = {
  lead: { details: 'leads', api: 'leads' },
  company: { details: 'companies', api: 'companies' },
};

// a child's own detail panel opens on its list page with `?id=<id>`; its notes list is `GET /v1/<api>/<id>/notes`
const CHILD_ROUTES: Record<NotesChild, { list: string; notesApi: string; accordionLabel: string }> = {
  task: { list: 'tasks', notesApi: 'tasks', accordionLabel: 'View Task Notes' },
  meeting: { list: 'meetings', notesApi: 'meetings', accordionLabel: 'View Meeting Notes' },
  'call log': { list: 'calls', notesApi: 'call-logs', accordionLabel: 'View Call Notes' },
};

export class NotesPage extends BasePage {
  // ───────────────────────────────────────────────────────
  // Locators
  // ───────────────────────────────────────────────────────

  // the same dual selector the other page objects use for the right-panel icons (the tooltip attribute, else the icon's own svg id)
  private readonly notesIcon = (): Locator =>
    this.page
      .locator('button.btn.btn-transparent[data-original-title="Notes"], button.btn.btn-transparent:has(svg #paint0_linear_972_2654):not([data-original-title])')
      .first();
  private readonly card = (): Locator =>
    this.page
      .locator('.card.note-container')
      .filter({ has: this.page.locator('h2').filter({ hasText: /^\s*Notes\s*$/ }) })
      .first();
  private readonly tabGroup = (): Locator => this.card().getByRole('group', { name: 'Filter notes by entity' });
  private readonly tabButtons = (): Locator => this.tabGroup().locator('button.notes-chip');
  private readonly tabLabels = (): Locator => this.tabGroup().locator('.notes-chip__label');
  private readonly tab = (name: string): Locator => this.tabGroup().getByRole('button', { name, exact: true });
  private readonly items = (): Locator => this.card().locator('article.note-item');
  private readonly countText = (): Locator => this.card().locator('.notes-count');
  private readonly emptyTitle = (): Locator => this.card().locator('.notes-empty__title');
  private readonly skeleton = (): Locator => this.card().locator('.note-skeleton__item');
  // the source link of the note that belongs to this child (found by its text, never by its position in the list)
  private readonly sourceLink = (kind: 'task' | 'meeting', id: number): Locator =>
    this.items().locator(`a.note-item__source--${kind}`).filter({ hasText: `${kind === 'task' ? 'Task' : 'Meeting'} #${id}` });
  private readonly noteTextFrames = (): Locator => this.card().locator('.note-text-container iframe');

  private readonly notesTextarea = (): Locator => this.page.locator('textarea.notes-textarea').first();
  private readonly noteEditor = (): Locator => this.page.locator('.ck-editor__editable[role="textbox"]').first();
  private readonly noteAddButton = (): Locator => this.page.locator('button.btn.btn-primary.d-block').filter({ hasText: /^Add$/ }).first();

  private readonly accordionToggle = (): Locator => this.page.locator('.notes-accordion__toggle').first();
  private readonly accordionLabel = (): Locator => this.page.locator('.notes-accordion__label').first();
  private readonly accordionRefresh = (): Locator => this.page.locator('.notes-accordion__refresh');
  private readonly accordionItems = (): Locator => this.page.locator('article.note-item');
  private readonly accordionSkeleton = (): Locator => this.page.locator('.note-skeleton__item');

  // ───────────────────────────────────────────────────────
  // Constructor
  // ───────────────────────────────────────────────────────

  constructor(page: Page) {
    super(page);
  }

  // ───────────────────────────────────────────────────────
  // Private helpers
  // ───────────────────────────────────────────────────────

  private notesListUrl(child: NotesChild): RegExp {
    return new RegExp(`^/v1/${CHILD_ROUTES[child].notesApi}/\\d+/notes/?$`);
  }

  // ───────────────────────────────────────────────────────
  // Navigation
  // ───────────────────────────────────────────────────────

  /**
   * Holds every `GET /v1/notes/relation` (the parent's own notes list) until `release()` is called, so a test can look at the panel
   * while it is still loading. Install it BEFORE opening the panel. The held request is continued untouched on release.
   */
  async holdOwnNotesList(): Promise<{ release: () => void }> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await this.page.route(/\/v1\/notes\/relation(\?|$)/, async (route: Route) => {
      await gate;
      await route.continue();
    });
    return { release };
  }

  /**
   * Opens the parent's details page and its Notes panel. The page waits for the parent's own `GET /v1/<entity>/<id>` first: the panel's
   * first request carries the entity's owner, and opened before that GET returned it goes out without it (HTTP 400, an app-team item
   * recorded in watch-items.md), so the icon is used only once the entity's data is in.
   */
  async openNotesPanel(parent: NotesParent, id: number): Promise<void> {
    const route = PARENT_ROUTES[parent];
    logger.info(`Opening the Notes panel of ${parent} ${id}`);
    const entityLoaded = this.armResponseWaitWithRecovery(
      (res) => new URL(res.url()).pathname === `/v1/${route.api}/${id}` && res.request().method() === 'GET',
      `GET /v1/${route.api}/${id} (the ${parent} the Notes panel belongs to)`,
      config.timeouts.navigation
    );
    entityLoaded.catch(() => undefined);
    await this.navigateTo(`${config.appUrl}/sales/${route.details}/details/${id}`);
    await entityLoaded;
    await this.click(this.notesIcon(), 'Notes icon');
    await this.withSessionExpiryRecovery(() => expect(this.card(), 'The Notes card should open').toBeVisible({ timeout: config.timeouts.expect }));
  }

  /** Opens a child's own detail panel (its list page with `?id=`), where its notes are the accordion. */
  async openChildPanel(child: NotesChild, id: number): Promise<void> {
    logger.info(`Opening the detail panel of ${child} ${id}`);
    await this.navigateTo(`${config.appUrl}/sales/${CHILD_ROUTES[child].list}/list?id=${id}`);
    await this.withSessionExpiryRecovery(() =>
      expect(this.accordionToggle(), `The ${child}'s notes accordion should be shown`).toBeVisible({ timeout: config.timeouts.navigation })
    );
  }

  // ───────────────────────────────────────────────────────
  // Actions
  // ───────────────────────────────────────────────────────

  /** Adds a note on the parent's own tab (the shared BasePage flow: own tab selected, baseline, add, count + 1). */
  async addOwnNote(noteText: string, ownTab: string): Promise<void> {
    await this.addNoteInOpenPanel(noteText, ownTab);
  }

  /** Deletes the first note of the parent's own tab through its trash button and inline prompt, then waits for the panel to settle. */
  async deleteFirstOwnNote(ownTab: string): Promise<void> {
    const { deleteFirstNote, waitForSettled } = this.notesPanel(ownTab);
    await deleteFirstNote();
    await waitForSettled();
  }

  /** The own tab's note count, read from the settled panel (the baseline before an add or a delete). */
  async ownNoteCount(ownTab: string): Promise<number> {
    const { rows, waitForSettled } = this.notesPanel(ownTab);
    await waitForSettled();
    return rows.count();
  }

  /** The own tab lists exactly `count` notes (retrying expect on the settled panel, never a one-shot count). */
  async expectOwnNoteCount(ownTab: string, count: number, description: string): Promise<void> {
    const { rows, waitForSettled } = this.notesPanel(ownTab);
    await waitForSettled();
    await this.withSessionExpiryRecovery(() => expect(rows, description).toHaveCount(count, { timeout: config.timeouts.expect }));
  }

  /** Waits for the panel to be ready (tabs enabled, own tab selected, no skeleton) via the shared helper. */
  async waitForPanelReady(ownTab: string): Promise<void> {
    await this.notesPanel(ownTab).waitForSettled();
  }

  /** Selects a tab (the buttons must be enabled) and waits for it to be the pressed one and its list to finish loading. */
  async selectTab(name: string): Promise<void> {
    logger.info(`Selecting the Notes tab "${name}"`);
    await this.click(this.tab(name), `Notes tab "${name}"`);
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.tab(name), `The Notes tab "${name}" should be the selected one`).toHaveAttribute('aria-pressed', 'true', {
        timeout: config.timeouts.expect,
      });
      await this.waitForListLoaded(this.skeleton(), 'The tab list should finish loading', { inFlight: NotesPage.NOTES_PANEL_CALLS });
    });
  }

  /**
   * Selects the Tasks tab and reports whether the environment has its related-notes endpoint. Staging 2026-12-07 (NT5 2/2): the backend
   * answers `POST /v1/notes/tasks/related/search` with 404 `{"status":"NOT_FOUND"}` and the app then shows "No notes found", which is
   * indistinguishable from a real empty tab. Returns false only for that 404 + NOT_FOUND (logged as a warning, KNOWN_ISSUES_ACTIVE KI class b);
   * any other answer returns true so the caller asserts for real and a 500 still fails.
   */
  async selectTasksTab(): Promise<boolean> {
    const related = this.armResponseWaitWithRecovery(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/v1/notes/tasks/related/search',
      'Tasks tab related notes (POST /v1/notes/tasks/related/search)',
      config.timeouts.navigation
    );
    related.catch(() => undefined);
    await this.selectTab('Tasks');
    const response = await related;
    if (response.status() !== 404) return true;
    const body = await response.text().catch(() => '');
    if (!body.includes('NOT_FOUND')) return true;
    logger.warn('This environment has no related-notes endpoint for tasks (POST /v1/notes/tasks/related/search answers 404 NOT_FOUND): the Tasks tab cannot list notes here');
    return false;
  }

  /** A note on a meeting, from the meeting's own detail panel (`POST /v1/meetings/<id>/notes`). */
  async addNoteOnMeeting(meetingId: number, noteText: string): Promise<void> {
    logger.info(`Adding a note on meeting ${meetingId}: "${noteText}"`);
    await this.openChildPanel('meeting', meetingId);
    await this.click(this.notesTextarea(), 'notes textarea');
    await this.noteEditor().waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.noteEditor().fill(noteText, { timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() => expect(this.noteAddButton(), 'Add should be enabled once the note has text').toBeEnabled({ timeout: config.timeouts.expect }));
    await this.saveAndAwait(() => this.noteAddButton().click(), {
      method: 'POST',
      urlRe: new RegExp(`^/v1/meetings/${meetingId}/notes/?$`),
      description: `Meeting note add (POST /v1/meetings/${meetingId}/notes)`,
    });
    logger.success(`Note added on meeting ${meetingId}`);
  }

  /** Expands a child's accordion; the notes list GET is armed before the click. */
  async expandAccordion(child: NotesChild): Promise<void> {
    if ((await this.accordionToggle().getAttribute('aria-expanded', { timeout: config.timeouts.expect })) === 'true') return;
    await this.saveAndAwait(() => this.accordionToggle().click(), {
      method: 'GET',
      urlRe: this.notesListUrl(child),
      description: `${child} notes list after expanding (GET /v1/${CHILD_ROUTES[child].notesApi}/<id>/notes)`,
    });
    await this.withSessionExpiryRecovery(() =>
      expect(this.accordionToggle(), 'The accordion should be expanded').toHaveAttribute('aria-expanded', 'true', { timeout: config.timeouts.expect })
    );
  }

  /** Clicks the accordion's refresh button; the notes list GET is armed before the click. */
  async refreshAccordion(child: NotesChild): Promise<void> {
    await this.saveAndAwait(() => this.accordionRefresh().click(), {
      method: 'GET',
      urlRe: this.notesListUrl(child),
      description: `${child} notes list after refresh (GET /v1/${CHILD_ROUTES[child].notesApi}/<id>/notes)`,
    });
    await this.withSessionExpiryRecovery(() => this.waitForListLoaded(this.accordionSkeleton(), 'The notes list should finish loading', { inFlight: NotesPage.NOTES_PANEL_CALLS }));
  }

  // ───────────────────────────────────────────────────────
  // Assertions
  // ───────────────────────────────────────────────────────

  /** The tabs, in this order and no others. */
  async expectTabs(names: string[]): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.tabLabels(), `The Notes tabs should be exactly: ${names.join(', ')}`).toHaveText(names, { timeout: config.timeouts.expect })
    );
  }

  /** `selected` is the only pressed tab; every other tab is not pressed. */
  async expectOnlyTabSelected(selected: string, names: string[]): Promise<void> {
    for (const name of names) {
      await this.withSessionExpiryRecovery(() =>
        expect(this.tab(name), `The Notes tab "${name}" should ${name === selected ? '' : 'not '}be the selected one`).toHaveAttribute(
          'aria-pressed',
          name === selected ? 'true' : 'false',
          { timeout: config.timeouts.expect }
        )
      );
    }
  }

  /** Every tab button is disabled (the panel is still loading) or none is (it has loaded). */
  async expectTabsDisabled(count: number, disabled: boolean): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.tabButtons(), `The Notes panel should show ${count} tabs`).toHaveCount(count, { timeout: config.timeouts.expect });
      await expect(
        this.tabGroup().locator(disabled ? 'button.notes-chip:not(:disabled)' : 'button.notes-chip:disabled'),
        disabled ? 'No Notes tab should be enabled while the panel loads' : 'Every Notes tab should be enabled once the panel has loaded'
      ).toHaveCount(0, { timeout: config.timeouts.expect });
    });
  }

  async expectCountText(text: string): Promise<void> {
    // QA 2026-12-07: the words are separate inline elements spaced by CSS, so the text content reads "1 noteonLeads"; whitespace between the words is optional.
    const words = text.trim().split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    await this.withSessionExpiryRecovery(() =>
      expect(this.countText(), 'The Notes count text').toHaveText(new RegExp(`^\\s*${words.join('\\s*')}\\s*$`), { timeout: config.timeouts.expect })
    );
  }

  async expectEmptyState(): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.emptyTitle(), 'The empty tab should say so').toHaveText('No notes found', { timeout: config.timeouts.expect });
      await expect(this.items(), 'An empty tab lists no notes').toHaveCount(0, { timeout: config.timeouts.expect });
    });
  }

  async expectNoteCount(count: number): Promise<void> {
    await this.withSessionExpiryRecovery(() => expect(this.items(), 'Notes listed on the tab').toHaveCount(count, { timeout: config.timeouts.expect }));
  }

  /** A listed note carries the child's source link: text "Task #<id>" / "Meeting #<id>" and the child's own list URL. */
  async expectSourceLink(kind: 'task' | 'meeting', id: number): Promise<void> {
    const link = this.sourceLink(kind, id);
    await this.withSessionExpiryRecovery(async () => {
      await expect(link, `A note should link to its ${kind} (#${id})`).toHaveCount(1, { timeout: config.timeouts.expect });
      await expect(link, `The ${kind} link should open the ${kind}'s own panel`).toHaveAttribute('href', `/sales/${kind}s/list?id=${id}`, {
        timeout: config.timeouts.expect,
      });
    });
  }

  // Every listed note's body text. The body lives in a CKEditor srcdoc iframe inside the note (`.note-text-container iframe`), so it is read
  // from the frames of THIS card only (the editor iframe is outside `.note-text-container`). `rows` is the number of listed notes, so a caller
  // can tell "every note has rendered its body" from "some frames are still empty".
  private async readNoteBodies(): Promise<{ rows: number; bodies: string[] }> {
    const rows = await this.items().count();
    const frames = this.noteTextFrames();
    const count = await frames.count();
    const bodies: string[] = [];
    for (let i = 0; i < count; i++) {
      bodies.push(
        await frames
          .nth(i)
          .evaluate((el: HTMLIFrameElement) => el.contentDocument?.body?.textContent?.trim() ?? '')
          .catch(() => '')
      );
    }
    return { rows, bodies };
  }

  /** The note text is listed on the shown tab (read from the card's own note frames). */
  async expectNoteText(text: string): Promise<void> {
    await expect
      .poll(async () => (await this.readNoteBodies()).bodies.some((body) => body.includes(text)), {
        timeout: config.timeouts.expect,
        message: `Note "${text}" should be listed on the tab`,
      })
      .toBe(true);
  }

  /**
   * The note text is NOT listed. Not vacuous: it only passes once the tab lists at least one note and every listed note has rendered its
   * body (one non-empty frame per note), so an unloaded or empty list can never satisfy it.
   */
  async expectNoteTextAbsent(text: string): Promise<void> {
    await expect
      .poll(
        async () => {
          const { rows, bodies } = await this.readNoteBodies();
          if (rows === 0 || bodies.length !== rows || bodies.some((body) => body === '')) return false;
          return !bodies.some((body) => body.includes(text));
        },
        { timeout: config.timeouts.expect, message: `Note "${text}" should not be listed (on a tab whose notes have all rendered)` }
      )
      .toBe(true);
  }

  /** A child's accordion before it is opened: its label, collapsed, and no refresh button yet. */
  async expectAccordionCollapsed(child: NotesChild): Promise<void> {
    await this.withSessionExpiryRecovery(async () => {
      await expect(this.accordionLabel(), 'The accordion label').toHaveText(CHILD_ROUTES[child].accordionLabel, { timeout: config.timeouts.expect });
      await expect(this.accordionToggle(), 'The accordion starts collapsed').toHaveAttribute('aria-expanded', 'false', { timeout: config.timeouts.expect });
      await expect(this.accordionRefresh(), 'The refresh button appears only once expanded').toHaveCount(0, { timeout: config.timeouts.expect });
    });
  }

  async expectAccordionRefreshShown(): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.accordionRefresh(), 'The refresh button should be shown once the accordion is expanded').toBeVisible({ timeout: config.timeouts.expect })
    );
  }

  async expectAccordionNoteCount(count: number): Promise<void> {
    await this.withSessionExpiryRecovery(() =>
      expect(this.accordionItems(), 'Notes listed in the accordion').toHaveCount(count, { timeout: config.timeouts.expect })
    );
  }
}
