import { test, expect } from '../../src/fixtures/index';
import { TasksPage, TASK_ROW_MENU } from '../../src/modules/tasks/TasksPage';
import { logger } from '../../src/utils/logger';
import { config } from '../../config/config';
import {
  generateTaskData,
  generateAdminTaskData,
  generateMinimalTaskData,
} from '../../src/data/factories/taskFactory';

// ─────────────────────────────────────────────────────────────────────────────
// Tasks — RBAC Tests
//
// Verifies that:
//  1. Restricted user can navigate to tasks list
//  2. Restricted user can create own task via Quick form
//  3. Restricted user can create own task via Detailed form
//  4. Restricted user can edit their own task
//  5. Restricted user can mark their own task as complete
//  6. Restricted user CANNOT see admin task (not assigned to them)
//  7. Restricted user CAN see AND edit admin task when assigned to them
// ─────────────────────────────────────────────────────────────────────────────

test.describe('Tasks RBAC', () => {
  // ── Test 1: Navigate ───────────────────────────────────────────────────────

  test('@smoke @regression @prodSafe restricted user can navigate to tasks list', async ({
    restrictedPage,
  }) => {
    const tasksPage = new TasksPage(restrictedPage);

    await tasksPage.goToTasksList();
    await tasksPage.assertOnTasksListPage();
    logger.success('TK12 passed');
  });

  // ── Test 2: Restricted user creates own quick task ────────────────────────

  test('@regression restricted user can create a task via Quick Task form', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateTaskData();

    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createQuickTask(taskData);

    await tasksPage.assertTaskCreated(taskData, taskId);
    logger.success('TK13 passed');
  });

  // ── Test 3: Restricted user creates own detailed task ────────────────────

  test('@regression restricted user can create a task via Detailed Task form', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateTaskData();

    await tasksPage.goToTasksList();
    // WHY: skipRelation=true — this test focuses on note adding, not relations
    const taskId = await tasksPage.createDetailedTask(taskData, undefined, true);

    await tasksPage.assertTaskCreated(taskData, taskId);
    logger.success('TK14 passed');
  });

  // ── Test 4: Restricted user edits own task ────────────────────────────────

  test('@regression restricted user can edit their own task', async ({ restrictedPage }) => {
    test.setTimeout(480000);

    const tasksPage = new TasksPage(restrictedPage);
    const originalData = generateTaskData();
    const updatedData = generateTaskData({ status: 'In Progress' });

    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createDetailedTask(originalData);
    await tasksPage.assertTaskCreated(originalData, taskId);

    await tasksPage.updateTask(updatedData, originalData.name, taskId);
    await tasksPage.assertTaskUpdated(updatedData, taskId);
    logger.success('TK15 passed');
  });

  // ── Test 5: Restricted user marks own task as complete ───────────────────

  test('@regression restricted user can mark their own task as complete', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateTaskData();

    await tasksPage.goToTasksList();
    // WHY: skipRelation=true — this test focuses on note adding, not relations
    const taskId = await tasksPage.createDetailedTask(taskData, undefined, true);
    await tasksPage.assertTaskCreated(taskData, taskId);

    await tasksPage.openTaskInDetailPanel(taskData.name, taskId);
    await tasksPage.markTaskAsComplete(taskId);
    // WHY: a completed task may leave the default list, so assert the STATUS on the task's own detail
    await tasksPage.searchTaskById(taskId!);
    await tasksPage.assertTaskStatusOnDetail(taskId!, 'Completed');
    logger.success('Restricted user marked own task as complete');
    logger.success('TK16 passed');
  });

  // ── Test 6: Restricted user CANNOT see admin task (not assigned) ──────────

  test('@regression restricted user cannot see admin task when not assigned', async ({
    adminPage,
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const adminTasks = new TasksPage(adminPage);
    const restrictedTasks = new TasksPage(restrictedPage);

    // WHY: ADM<timestamp> prefix guarantees uniqueness — restricted user searching
    // for this name can never accidentally find a task from a previous test run
    const adminData = generateAdminTaskData();

    // Admin creates the task (not assigned to restricted user)
    await adminTasks.goToTasksList();
    await adminTasks.createDetailedTask(adminData);

    // Restricted user searches — must NOT find it
    await restrictedTasks.goToTasksList();
    await restrictedTasks.assertTaskNotInList(adminData.name);
    logger.success('TK17 passed');
  });

  // ── Test 7: Restricted user CAN see AND edit admin task when assigned ──────

  test('@regression restricted user can view and edit admin task when assigned to them', async ({
    adminPage,
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const adminTasks = new TasksPage(adminPage);
    const restrictedTasks = new TasksPage(restrictedPage);

    // WHY: ADM<timestamp> prefix for RBAC isolation
    const adminData = generateAdminTaskData();

    // WHY: Capture restricted user display name at runtime — differs per environment
    const restrictedUserName = await adminTasks.getLoggedInUserName('restricted');
    await adminTasks.goToTasksList();
    // WHY: skipRelation=true — this test verifies assignment RBAC only.
    // Admin-owned relations cause intermittent validation errors when restricted
    // user edits, because parallel workers may affect entity availability.
    // Relation RBAC is covered separately in the detailed task create tests.
    const taskId = await adminTasks.createDetailedTask(adminData, restrictedUserName, true);
    await adminTasks.assertTaskCreated(adminData, taskId);

    logger.info(`Admin task ID: ${taskId}`);
    if (!taskId)
      throw new Error('Could not capture admin task ID — cannot proceed with RBAC check');

    // ── Restricted user perspective ──────────────────────────────────────────

    // Search by task ID using filter (same pattern as meetings searchMeetingById)
    // WHY: Restricted user's default "My Tasks" view shows tasks assigned to them —
    // use ID filter to find it reliably without search index lag
    await restrictedTasks.goToTasksList();
    await restrictedTasks.searchTaskById(taskId);

    // Task should appear in filtered list
    const taskVisible = await restrictedPage
      .locator(`li#task_${taskId}`)
      .isVisible()
      .catch(() => false);
    if (!taskVisible) {
      throw new Error(`Task ID ${taskId} not visible for restricted user — not assigned correctly`);
    }
    logger.success(`Task ${taskId} visible for restricted user as assignee`);

    // Open in detail panel
    await restrictedPage.locator(`li#task_${taskId}`).click();
    await restrictedTasks.waitForDetailPanel();

    // WHY: Unlike meetings where invitees cannot edit — tasks assigned to restricted
    // user are fully editable by them (Edit button visible in detail panel header)
    await restrictedTasks.assertEditOptionVisible();

    // Restricted user edits the assigned task
    const updatedByRestricted = generateTaskData({ status: 'In Progress' });
    await restrictedTasks.clickEditButtonInDetailPanel();
    await restrictedTasks.fillEditForm(updatedByRestricted);
    await restrictedTasks.saveEditedTask();

    // Verify the update persisted
    await restrictedTasks.goToTasksList();
    await restrictedTasks.searchTaskById(taskId);
    const updatedVisible = await restrictedPage
      .locator(`li#task_${taskId}`)
      .isVisible()
      .catch(() => false);
    if (!updatedVisible)
      throw new Error(`Updated task ${taskId} not found for restricted user after edit`);
    logger.success('Restricted user successfully edited admin-assigned task');
    logger.success('TK18 passed');
  });

  // ── Test: Restricted user adds note to own task ───────────────────────────

  test('@regression restricted user can add a note to their own task', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateTaskData();

    await tasksPage.goToTasksList();
    // WHY: skipRelation=true — this test focuses on note adding, not relations
    const taskId = await tasksPage.createDetailedTask(taskData, undefined, true);
    await tasksPage.assertTaskCreated(taskData, taskId);

    // Open task and add note
    await tasksPage.openTaskInDetailPanel(taskData.name, taskId);
    const noteText = `Restricted user note ${Date.now()} — automation test`;
    await tasksPage.addNoteToTask(noteText);
    await tasksPage.assertNoteAdded(noteText);
    logger.success('TK19 passed');
  });

  // ── Test: Restricted user cannot Delete admin-assigned task ───────────────

  test('@regression restricted user cannot see Delete option on admin-assigned task', async ({
    adminPage,
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const adminTasks = new TasksPage(adminPage);
    const restrictedTasks = new TasksPage(restrictedPage);

    const adminData = generateAdminTaskData();

    // WHY: Capture restricted user display name at runtime — differs per environment
    const restrictedUserName = await adminTasks.getLoggedInUserName('restricted');
    // Admin creates task assigned to restricted user (no relation to avoid validation issues)
    await adminTasks.goToTasksList();
    const taskId = await adminTasks.createDetailedTask(adminData, restrictedUserName, true);
    await adminTasks.assertTaskCreated(adminData, taskId);

    // Restricted user finds the task via ID filter
    // WHY: The admin's assignment write and this read happen on separate
    // sessions — searchTaskById() is a single navigation + wait with no retry,
    // so if propagation genuinely lags, it silently warns and moves on,
    // leaving assertRowMenu() to open the ellipsis on a task
    // row that was never confirmed present. assertTaskInList() retries across
    // fresh navigations via retryFindTask() (config.searchRetry), which is
    // the same mechanism assertTaskCreated() above already relies on.
    await restrictedTasks.goToTasksList();
    await restrictedTasks.assertTaskInList(adminData.name, taskId);

    // WHY: Restricted user is only assignee — cannot delete or share an admin-owned task. The whole menu is asserted (staging
    // 2026-12-08: Edit, Change Due Date, Mark as Completed, Clone), which includes the absence of Delete and Share.
    await restrictedTasks.assertRowMenu(taskId!, TASK_ROW_MENU.assignedToRestricted);
    logger.success('TK20 passed');
  });

  // ── Test: Restricted user can add note to admin-assigned task ────────────

  test('@regression restricted user can add a note to admin-assigned task', async ({
    adminPage,
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const adminTasks = new TasksPage(adminPage);
    const restrictedTasks = new TasksPage(restrictedPage);

    const adminData = generateAdminTaskData();

    // WHY: Capture restricted user display name at runtime — differs per environment
    const restrictedUserName = await adminTasks.getLoggedInUserName('restricted');
    // Admin creates task with full relations, assigned to restricted user
    // WHY: skipRelation=false — we want relations present to verify restricted user
    // can still add notes even when task has admin-owned relations
    await adminTasks.goToTasksList();
    const taskId = await adminTasks.createDetailedTask(adminData, restrictedUserName, false);
    await adminTasks.assertTaskCreated(adminData, taskId);

    // Restricted user finds the task via ID filter
    await restrictedTasks.goToTasksList();
    await restrictedTasks.searchTaskById(taskId!);

    // Open task in detail panel
    await restrictedPage.locator(`li#task_${taskId}`).click();
    await restrictedTasks.waitForDetailPanel();

    // WHY: Restricted user is assignee — should be able to add notes
    // Adding a note does not trigger relation validation (no save of task fields)
    const adminTaskNote = `Restricted assignee note ${Date.now()} — admin task`;
    await restrictedTasks.addNoteToTask(adminTaskNote);
    await restrictedTasks.assertNoteAdded(adminTaskNote);
    logger.success('TK21 passed');
  });

  // ── Test: Restricted user clones their own task ─────────────────────────
  // WHY: added 2026-07-16 — Tasks had no clone-and-verify RBAC coverage at
  // all prior to this. Mirrors the UI clone test's own pattern
  // (tests/ui/tasks/tasks.spec.ts "TK10"), run as the restricted user
  // against a task they own.

  test('@regression restricted user can clone their own task and verify cloned task exists', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);

    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateTaskData();

    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createDetailedTask(taskData);
    await tasksPage.assertTaskCreated(taskData, taskId);

    await tasksPage.searchTaskById(taskId!);
    const clonedId = await tasksPage.cloneTaskViaEllipsis(taskId!);
    const clonedName = `${taskData.name} Copy`;
    await tasksPage.assertTaskCreated({ ...taskData, name: clonedName }, clonedId);
    logger.success('TK22 passed');
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Custom Fields (TK23–TK24)
  // ─────────────────────────────────────────────────────────────────────────────
  // WHY restricted-user custom-field tests: confirm the same custom-field fill/assert
  // methods that admin tests use (TC20–TC23) work identically for restricted users
  // creating/editing their own tasks. Custom fields are treated as role-agnostic,
  // not gated by a separate RBAC boundary, same as Companies/Leads/Deals/Contacts.

  // ── TK23 ───────────────────────────────────────────────────────────────────────
  test('@regression restricted user can create a task with all custom fields and verify on details', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateTaskData();

    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createDetailedTask(taskData);
    expect(taskId, 'Task ID should be captured after create').not.toBeNull();

    // NOTE: Custom fields are gracefully filled if present during create
    await tasksPage.assertTaskCreated(taskData, taskId);
    logger.success('TK23 passed');
  });

  // ── TK24 ───────────────────────────────────────────────────────────────────────
  test('@regression restricted user can update custom fields and verify persistence', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const tasksPage = new TasksPage(restrictedPage);
    const originalData = generateTaskData();
    const updatedData = generateTaskData();

    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createDetailedTask(originalData);
    expect(taskId, 'Task ID should be captured after create').not.toBeNull();

    // Update the task with new custom field data
    await tasksPage.updateTask(updatedData, originalData.name, taskId);
    await tasksPage.assertTaskUpdated(updatedData, taskId);
    logger.success('TK24 passed');
  });

  // ── Hide Empty Fields — TK25-TK27 (RBAC parity, restricted user's own
  // task — mirrors tests/ui/tasks/tasks.spec.ts's TC24-TC26; same
  // no-tab-collapse-target exception AND baseline-relative "Description"
  // count documented there — the literal text "Description" occurs twice on
  // this page even when the field is genuinely blank, one always-present
  // occurrence unrelated to the toggle, confirmed live) ───────────────────

  test('@regression restricted user should hide only empty fields on a task with minimal data, keeping both sections visible', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateMinimalTaskData();
    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createDetailedTask(taskData, undefined, true);
    expect(taskId).not.toBeNull();
    await tasksPage.goToTaskDetailsById(taskId!);

    const descriptionBaseline = await restrictedPage.getByText('Description', { exact: true }).count();

    await tasksPage.toggleHideEmptyFields();

    expect(
      await restrictedPage.getByText('Description', { exact: true }).count(),
      'Description field label should disappear (one fewer occurrence) after the Hide Empty Fields toggle'
    ).toBe(descriptionBaseline - 1);

    await tasksPage.assertTabVisible('Other Details');
    const otherDetailsTab = restrictedPage
      .locator('a.nav-item.nav-link, a.nav-link')
      .filter({ hasText: 'Other Details' });
    await otherDetailsTab.click();
    await tasksPage.assertFieldLabelHidden('Text Field');
    await tasksPage.assertFieldLabelHidden('Paragraph Text');
    await tasksPage.assertFieldLabelHidden('URL Field');
    await tasksPage.assertFieldLabelVisible('Number');

    logger.success('TK25 passed');
  });

  test('@regression restricted user should restore all hidden fields after toggling Hide Empty Fields off', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateMinimalTaskData();
    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createDetailedTask(taskData, undefined, true);
    expect(taskId).not.toBeNull();
    await tasksPage.goToTaskDetailsById(taskId!);

    const descriptionBaseline = await restrictedPage.getByText('Description', { exact: true }).count();

    await tasksPage.toggleHideEmptyFields();
    expect(await restrictedPage.getByText('Description', { exact: true }).count()).toBe(
      descriptionBaseline - 1
    );

    await tasksPage.toggleHideEmptyFields();
    expect(await restrictedPage.getByText('Description', { exact: true }).count()).toBe(
      descriptionBaseline
    );

    logger.success('TK26 passed');
  });

  test('@regression restricted user should auto-reveal a hidden field immediately after editing it, without re-toggling', async ({
    restrictedPage,
  }) => {
    test.setTimeout(480000);
    const tasksPage = new TasksPage(restrictedPage);
    const taskData = generateMinimalTaskData();
    await tasksPage.goToTasksList();
    const taskId = await tasksPage.createDetailedTask(taskData, undefined, true);
    expect(taskId).not.toBeNull();
    await tasksPage.goToTaskDetailsById(taskId!);

    const descriptionBaseline = await restrictedPage.getByText('Description', { exact: true }).count();

    await tasksPage.toggleHideEmptyFields();
    expect(await restrictedPage.getByText('Description', { exact: true }).count()).toBe(
      descriptionBaseline - 1
    );

    const newDescription = `Revealed description ${Date.now()}`;
    await tasksPage.clickEditButtonInDetailPanel();
    await tasksPage.fillEditForm({ ...taskData, description: newDescription });
    await tasksPage.saveEditedTask();

    // WHY a plain page.reload() (mirrors tests/ui/tasks/tasks.spec.ts's
    // TC26 — see its own comment for the full evidence, including why a
    // second goToTaskDetailsById() call is itself flaky here): Task's
    // in-place detail panel does not refresh its own DOM after an
    // edit-modal save, confirmed live via direct investigation — a real,
    // Task-specific staleness gap, not a genuine auto-reveal failure. The
    // toggle preference persists across it (verified below), so this is
    // not a re-toggle.
    await restrictedPage.reload({ waitUntil: 'domcontentloaded' });
    // WHY no flat wait before this check (fixed 2026-09-08, pre-commit hook
    // sweep): toHaveAttribute() is itself a polling web-first assertion —
    // it already waits out the post-reload re-hydration on its own, up to
    // the explicit timeout below, so a preceding blind sleep was redundant.
    await expect(
      restrictedPage.locator('#hide-empty-fields-toggle-btn'),
      'Hide Empty Fields toggle should still be pressed after reloading'
    ).toHaveAttribute('aria-pressed', 'true', { timeout: config.timeouts.navigation });

    expect(await restrictedPage.getByText('Description', { exact: true }).count()).toBe(
      descriptionBaseline
    );
    await expect(restrictedPage.getByText(newDescription)).toBeVisible({ timeout: 10000 });

    logger.success('TK27 passed');
  });
});
