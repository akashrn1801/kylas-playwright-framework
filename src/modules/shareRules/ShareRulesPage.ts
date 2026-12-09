import { Page, Locator, Response, expect } from '@playwright/test';
import { BasePage } from '../../core/BasePage';
import { SHARE_ENTITIES, ShareEntityType, SharePermission, SharePermissionSet } from '../../core/sharePermissions';
import { config } from '../../../config/config';
import { logger } from '../../utils/logger';

// WHY this module exists (2026-10-30, Leads coverage work): every "Share" on a record creates a
// share rule, and the rules of ALL entities are managed on ONE setup page — Setup → Data Management
// → Share Data (/setup/data-management/sharing/entities/list). Confirmed live: the list can be
// filtered to a record's rule, a rule opens on /…/edit/<ruleId> with one switch per permission,
// Save changes it and Delete removes it. This page object is therefore entity-agnostic: the entity
// comes in as a parameter (SHARE_ENTITIES in src/core/sharePermissions.ts) and nothing here names a
// lead. Only the Lead entity's whole flow has been exercised live — see SHARE_ENTITIES for how to add another.

export class ShareRulesPage extends BasePage {
  // two minutes: the longest list lag seen was ~80 s (a rule missing from the filtered list after its share)
  private static readonly RULE_LIST_LAG_BUDGET_MS = 120000;

  // ──────────────────────────────────────────────────────────
  // Locators
  // ──────────────────────────────────────────────────────────

  private readonly filterButton = (): Locator => this.page.locator('#filter-action');

  private readonly filterPanel = (): Locator => this.page.locator('#filterModal');

  // WHY an id SUFFIX: the full id is `undefined_undefinedundefined_input_entityId` — the field's own
  // internal name is the stable part, nothing in it is a layout position
  private readonly filterEntityLookupInput = (): Locator =>
    this.filterPanel().locator('[id$="_input_entityId"]');

  private readonly listRows = (): Locator =>
    this.page.locator('.rt-tr[role="row"]:has(input[id^="check_"]:not(#check_all))');

  private readonly totalRecords = (): Locator => this.page.locator('#totalRecords').first();

  // `.custom-control` (the visible box), not the label: the label has no size of its own
  private readonly permissionSwitch = (permission: SharePermission): Locator =>
    this.page.locator(`.custom-control:has(#inp_${permission})`);

  // WHY an id SUFFIX (same convention as filterEntityLookupInput): `undefined_22_` is a position in the
  // form, `_input_fromId` is the field's own internal name. The id sits on react-select's text input.
  private readonly recordOwnerInput = (): Locator => this.page.locator('[id$="_input_fromId"]');

  // The open react-select menu is rendered in a body-level portal, so it cannot be scoped to its control
  private readonly openSelectMenu = (): Locator => this.page.locator('.is-invalid__menu');

  private readonly permissionInput = (permission: SharePermission): Locator =>
    this.page.locator(`#inp_${permission}`);

  private readonly saveButton = (): Locator => this.page.getByRole('button', { name: 'Save', exact: true });

  // The rule page's own header (verified live): the only Delete button on the page
  private readonly deleteButton = (): Locator =>
    this.page.locator('.share-rule-header-section button.btn-danger').filter({ hasText: /^\s*Delete\s*$/ });

  // The confirmation dialog is aria-hidden while shown, so role queries cannot see it
  private readonly confirmDialog = (): Locator => this.page.locator('#confirmModal.show');

  private readonly deleteConfirmButton = (): Locator =>
    this.confirmDialog().locator('button').filter({ hasText: /^\s*Delete\s*$/ });

  // ──────────────────────────────────────────────────────────
  // Constructor
  // ──────────────────────────────────────────────────────────

  constructor(page: Page) {
    super(page);
  }

  // ──────────────────────────────────────────────────────────
  // Navigation
  // ──────────────────────────────────────────────────────────

  async goToShareRulesList(): Promise<void> {
    logger.info('Navigating to the Share Data rules list');
    await this.navigateTo(`${config.appUrl}/setup/data-management/sharing/entities/list`);
    await this.withSessionExpiryRecovery(() =>
      expect(this.totalRecords()).toBeVisible({ timeout: config.timeouts.navigation })
    );
    logger.success('On the Share Data rules list');
  }

  // ──────────────────────────────────────────────────────────
  // Find a rule
  // ──────────────────────────────────────────────────────────

  // Filter the list to the rules of ONE record: Entity → type the record's name → pick it → Apply.
  // WHY retried: the record lookup reads the search index, which trails a brand-new record briefly
  // (documented lookup-indexing lag, KNOWN_ISSUES_ACTIVE.md); bounded by the navigation timeout.
  async filterByRecord(entityType: ShareEntityType, recordName: string): Promise<void> {
    const { label } = SHARE_ENTITIES[entityType];
    logger.info(`Filtering share rules by ${label}: ${recordName}`);
    await this.click(this.filterButton(), 'filter button');
    await this.withSessionExpiryRecovery(() =>
      expect(this.filterPanel()).toBeVisible({ timeout: config.timeouts.expect })
    );
    await this.click(this.filterPanel().locator('.select__control').first(), 'filter field select');
    const entityOption = this.page.locator('.select__option').filter({ hasText: /^\s*Entity\s*$/ }).first();
    await entityOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
    await this.click(entityOption, 'Entity filter option');

    // Choosing "Entity" adds an "Entity Type" filter next to it, set to Lead by default (its options on staging 2026-12-08: Lead,
    // Contact, Task, Deal, Company). Any other entity is picked from that select before the record lookup.
    const typeControl = this.filterPanel().locator('.select__control').filter({ has: this.page.locator('.select__single-value', { hasText: /^Lead$/ }) });
    if (label !== SHARE_ENTITIES.LEAD.label) {
      await this.click(typeControl.first(), 'Entity Type select');
      const typeOption = this.page.locator('.select__option').filter({ hasText: new RegExp(`^\\s*${label}\\s*$`) }).first();
      await typeOption.waitFor({ state: 'visible', timeout: config.timeouts.expect });
      await this.click(typeOption, `Entity Type ${label}`);
    }
    await this.withSessionExpiryRecovery(() =>
      expect(this.filterPanel().locator('.select__single-value').filter({ hasText: new RegExp(`^${label}$`) }), `Entity Type filter shows ${label}`).toBeVisible({
        timeout: config.timeouts.expect,
      })
    );

    // The lookup's open menu is rendered outside the filter panel (verified live), so it is found as the one
    // open react-select menu, not by a bare class substring that also matches Bootstrap `dropdown-menu` blocks
    const recordOption = this.page
      .locator('div[class$="-menu"]:not(.dropdown-menu) div[class$="-option"]')
      .filter({ hasText: recordName })
      .first();
    await expect
      .poll(
        async () => {
          await this.filterEntityLookupInput().fill('', { timeout: config.timeouts.expect });
          await this.filterEntityLookupInput().fill(recordName, { timeout: config.timeouts.expect });
          return recordOption
            .waitFor({ state: 'visible', timeout: config.timeouts.expect })
            .then(() => true)
            .catch(() => false);
        },
        { timeout: config.timeouts.navigation, intervals: [1000, 2000], message: `${label} "${recordName}" in the lookup` }
      )
      .toBe(true);
    await this.click(recordOption, 'record option');
    await this.click(this.filterPanel().getByText('Apply', { exact: true }), 'Apply filter');
    await this.withSessionExpiryRecovery(() =>
      expect(this.filterPanel()).toBeHidden({ timeout: config.timeouts.expect })
    );
    logger.success(`Share rules filtered by ${label}: ${recordName}`);
  }

  async getListedRuleCount(): Promise<number> {
    const text = (await this.totalRecords().innerText()).replace(/,/g, '');
    const match = text.match(/(\d+)\s+items?/);
    if (!match) throw new Error(`getListedRuleCount: unexpected total text "${text}"`);
    return Number(match[1]);
  }

  // WHY (stage, 2026-12-03, bundle index.01792c004e0b688c; run 1 on index.e8e785e421aef3f0 did not do it):
  // the rule edit page opens its Record Owner "From" menu by itself on load. Its full-viewport blocker
  // (`css-1dsbpcp`) then covers the permission switches and Delete. Closed by BLURRING the input, not with
  // Escape: blur makes react-select close the menu and clear only the typed search text, it never selects
  // an option or touches the chosen value, whereas Escape is the key react-select also uses to clear a
  // value. Only acts when a menu is open (instant check, no wait), so it stays correct if the app reverts.
  private async closeRecordOwnerMenuIfOpen(): Promise<void> {
    if ((await this.openSelectMenu().count()) === 0) return;
    await this.recordOwnerInput().blur({ timeout: config.timeouts.expect });
    await this.withSessionExpiryRecovery(() =>
      expect(this.openSelectMenu(), 'Record Owner menu closed after blur').toHaveCount(0, {
        timeout: config.timeouts.expect,
      })
    );
    logger.warn(
      '[share rule edit page] Record Owner menu was open on load (app behaviour change on stage), closed it'
    );
  }

  // WHY the id comes from the list row's checkbox (`#check_<id>`), never from the POST response of the share (live 2026-12-08: the
  // response id equals the rule id for leads but not for companies or deals), and WHY exactly one row whose text holds the FULL record
  // name: a bare name prefix matched two or three rules, and a rule must only ever be changed or deleted on a single full-name match.
  // The list reads the search index, which trails a new rule (a rule was missing for ~80 s once), so the whole filter is repeated inside a
  // bounded budget and exhausting it fails loudly with what the list showed.
  async findRuleIdForRecord(entityType: ShareEntityType, recordName: string): Promise<number> {
    const { label } = SHARE_ENTITIES[entityType];
    let ruleId = 0;
    let lastFailure = 'no attempt finished';
    try {
      await expect(async () => {
        try {
          await this.goToShareRulesList();
          await this.filterByRecord(entityType, recordName);
          const rows = this.listRows().filter({ hasText: new RegExp(`${this.escapeRegExp(label)}\\s*\\(.*${this.escapeRegExp(recordName)}`, 'i') });
          await expect(rows, `Rules listed for ${label} "${recordName}"`).toHaveCount(1, { timeout: config.timeouts.expect });
          const checkboxId = await rows.first().locator('input[id^="check_"]:not(#check_all)').getAttribute('id');
          const match = checkboxId?.match(/^check_(\d+)$/);
          if (!match) throw new Error(`no rule id in the row checkbox "${checkboxId}"`);
          ruleId = Number(match[1]);
        } catch (error) {
          lastFailure = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }).toPass({ timeout: ShareRulesPage.RULE_LIST_LAG_BUDGET_MS, intervals: [2000, 5000] });
    } catch {
      throw new Error(
        `findRuleIdForRecord: no single ${label} share rule for "${recordName}" within ${ShareRulesPage.RULE_LIST_LAG_BUDGET_MS / 1000} s. Last attempt: ${lastFailure}`
      );
    }
    logger.success(`Share rule ${ruleId} found for ${label} "${recordName}"`);
    return ruleId;
  }

  // Opens a rule's own page by its id and waits for its switches
  async openRuleById(ruleId: number): Promise<void> {
    await this.navigateTo(`${config.appUrl}/setup/data-management/sharing/entities/edit/${ruleId}`);
    await this.withSessionExpiryRecovery(() =>
      expect(this.permissionInput('read')).toBeVisible({ timeout: config.timeouts.navigation })
    );
    await this.closeRecordOwnerMenuIfOpen();
  }

  // ──────────────────────────────────────────────────────────
  // Edit / delete a rule
  // ──────────────────────────────────────────────────────────

  // WHY partial: `delete` is part of a share but has no switch on the rule page
  async getPermissionStates(): Promise<Partial<SharePermissionSet>> {
    const states: Partial<SharePermissionSet> = {};
    for (const permission of ['read', 'update', 'note', 'task', 'meeting', 'call', 'email', 'sms', 'document'] as SharePermission[]) {
      states[permission] = await this.permissionInput(permission).isChecked();
    }
    return states;
  }

  async assertPermissionSwitchLocked(permission: SharePermission): Promise<void> {
    await expect(this.permissionInput(permission), `${permission} switch is locked`).toBeDisabled({
      timeout: config.timeouts.expect,
    });
  }

  async setPermission(permission: SharePermission, enabled: boolean): Promise<void> {
    logger.info(`Setting share permission ${permission} to ${enabled ? 'on' : 'off'}`);
    if ((await this.permissionInput(permission).isChecked()) !== enabled) {
      await this.click(this.permissionSwitch(permission), `${permission} switch`);
    }
    await expect(this.permissionInput(permission)).toBeChecked({ checked: enabled, timeout: config.timeouts.expect });
  }

  async saveRule(): Promise<void> {
    logger.info('Saving the share rule');
    const saveResponsePromise: Promise<Response> = this.armResponseWaitWithRecovery(
      (res) => /\/v1\/[a-z-]+\/\d+\/share\/\d+$/.test(res.url()) && res.request().method() === 'PUT',
      'share rule save response',
      config.timeouts.navigation
    );
    await this.click(this.saveButton(), 'save');
    const response = await saveResponsePromise;
    expect(response.status(), 'Saving the share rule should succeed').toBe(200);
    await this.withSessionExpiryRecovery(() =>
      expect(this.page).toHaveURL(/\/sharing\/entities\/list/, { timeout: config.timeouts.navigation })
    );
    logger.success('Share rule saved');
  }

  async deleteRule(): Promise<void> {
    logger.info('Deleting the share rule');
    await this.click(this.deleteButton(), 'delete');
    await this.withSessionExpiryRecovery(() =>
      expect(this.confirmDialog()).toContainText('Are you sure you want to delete this share rule?', {
        timeout: config.timeouts.expect,
      })
    );
    const deleteResponsePromise: Promise<Response> = this.armResponseWaitWithRecovery(
      (res) => /\/v1\/share-rules\/\d+\/delete$/.test(res.url()) && res.request().method() === 'DELETE',
      'share rule delete response',
      config.timeouts.navigation
    );
    await this.click(this.deleteConfirmButton(), 'confirm delete');
    const response = await deleteResponsePromise;
    expect(response.status(), 'Deleting the share rule should succeed').toBe(200);
    await this.withSessionExpiryRecovery(() =>
      expect(this.page).toHaveURL(/\/sharing\/entities\/list/, { timeout: config.timeouts.navigation })
    );
    logger.success('Share rule deleted');
  }
}
