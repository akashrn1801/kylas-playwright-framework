import { Page, Locator } from '@playwright/test';
import { BasePage } from '../../core/BasePage';
import { config } from '../../../config/config';
import { logger } from '../../utils/logger';

// WHY this module exists (2026-12-08, live survey of /setup as admin and as the restricted user): a restricted user does enter /setup and
// gets a reduced view. A page it may not use shows only "Forbidden" beside a "Home" button (no sidebar); a page that is not there shows
// "Not Found"; a page it may use shows the Setup sidebar. This page object only OPENS a Setup path and reads which of the three came back;
// it clicks nothing. It is the one place for that check (Billing's RBAC test uses it), so any later Setup access check reuses it.
export type SetupPageVerdict = 'forbidden' | 'not-found' | 'loaded';

export class SetupAccessPage extends BasePage {
  private readonly forbiddenText = (): Locator => this.page.getByText('Forbidden', { exact: true });
  private readonly notFoundText = (): Locator => this.page.getByText('Not Found', { exact: true });
  private readonly sidebarLinks = (): Locator => this.page.locator('aside a[href]');

  constructor(page: Page) {
    super(page);
  }

  /**
   * Opens a /setup path and reports what the app answered with.
   *
   * WHY a plain goto, not navigateTo() + withSessionExpiryRecovery(): "Forbidden" is also what an invalid session renders, so those
   * combinators would try to "recover" from the very page a restricted user is expected to see (the Billing RBAC check hit the same
   * collision before it moved here). A session that really expired is caught by the run's session checks before the run starts.
   */
  async openAndReadVerdict(path: string): Promise<SetupPageVerdict> {
    logger.info(`Opening ${path}`);
    await this.page.goto(`${config.appUrl}${path}`, { waitUntil: 'domcontentloaded' });
    await this.forbiddenText().or(this.notFoundText()).or(this.sidebarLinks().first()).first().waitFor({
      state: 'visible',
      timeout: config.timeouts.navigation,
    });
    if (await this.forbiddenText().isVisible()) return 'forbidden';
    if (await this.notFoundText().isVisible()) return 'not-found';
    return 'loaded';
  }
}
