import AxeBuilder from '@axe-core/playwright';
import type { TSchedule } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import type { AgentSummary } from '../agents.helpers';
import { getAccessToken, requestJson, uniqueName } from '../helpers';
import { openAutomations, newAutomation } from '../automations.helpers';
import { cleanupAgent } from '../agents.helpers';
import { expect, test } from '../fixtures';

/** A schedule on its own agent, removed with it, for the editor to open. */
async function seed(page: Page) {
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentSummary>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: { name: uniqueName('Editor agent'), provider: 'Mock Provider A', model: 'mock-model-a' },
  });
  const schedule = await requestJson<TSchedule>(page, {
    path: '/api/schedules',
    token,
    method: 'POST',
    body: {
      name: uniqueName('Editor schedule'),
      prompt: 'Summarize the day',
      agent_id: agent.id,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      clientRequestId: uniqueName('editor-intent'),
    },
  });
  const cleanup = async () => {
    await requestJson(page, {
      path: `/api/schedules/${encodeURIComponent(schedule.id)}`,
      token,
      method: 'DELETE',
    }).catch(() => undefined);
    await cleanupAgent(page, agent.id);
  };
  return { token, agent, schedule, cleanup };
}

test.describe('schedule editor (panel and full page)', () => {
  test('opens a schedule in the side panel, saves, expands to full page, starts a new schedule, and passes axe @scenario:schedule-editor-opens-from-automations-and-saves', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seed(page);
    try {
      const panel = await openAutomations(page);
      const row = panel.locator(`[data-automation-id="${fixture.schedule.id}"]`);
      await expect(row).toBeVisible({ timeout: 15_000 });

      // Clicking the row opens the unified schedule editor inside the side panel.
      await row.getByRole('button', { name: new RegExp(`^${fixture.schedule.name}`) }).click();
      const panelEditor = page.getByTestId('automations-schedule-panel-editor');
      const form = panelEditor.getByRole('form', { name: 'Edit schedule' });
      await expect(form).toBeVisible();
      await expect(form.locator('#schedule-panel-name')).toBeFocused();

      const panelScan = await new AxeBuilder({ page })
        .include('[data-testid="automations-schedule-panel-editor"]')
        .analyze();
      expect(panelScan.violations).toEqual([]);

      const renamed = `${fixture.schedule.name} renamed`;
      await form.locator('#schedule-panel-name').fill(renamed);
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && response.url().includes('/api/schedules/'),
      );
      await panelEditor.getByRole('button', { name: 'Save', exact: true }).click();
      expect((await saved).ok()).toBeTruthy();

      // Expand hands the schedule off to the full-page editor and closes the panel editor.
      await panelEditor.getByRole('button', { name: 'Open in full page' }).click();
      await expect(page).toHaveURL(
        new RegExp(`/automations\\?schedule=${fixture.schedule.id}(&|$)`),
      );
      await expect(panelEditor).toBeHidden();
      await expect(page.getByTestId('app-pane')).not.toHaveAttribute('inert');
      await expect(page.getByRole('form', { name: 'Edit schedule' })).toBeVisible();

      const pageScan = await new AxeBuilder({ page }).include('[data-page-form]').analyze();
      expect(pageScan.violations).toEqual([]);

      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(page).not.toHaveURL(/[?&]schedule=/);

      // Reopen the panel and confirm the renamed schedule and create flow.
      const listAgain = await openAutomations(page);
      await expect(
        listAgain.locator(`[data-automation-id="${fixture.schedule.id}"]`),
      ).toContainText(renamed, { timeout: 15_000 });

      await newAutomation(page).click();
      await page.getByRole('menuitem', { name: 'Schedule', exact: true }).click();
      await expect(page.getByRole('form', { name: 'New schedule' })).toBeVisible();
      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(page.getByRole('form', { name: 'New schedule' })).toBeHidden();
    } finally {
      await fixture.cleanup();
    }
  });

  test('unsaved edits ask before leaving on the full-page editor, and Save and leave stores them first @scenario:schedule-editor-asks-before-leaving-unsaved-edits', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seed(page);
    try {
      const panel = await openAutomations(page);
      const row = panel.locator(`[data-automation-id="${fixture.schedule.id}"]`);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.getByRole('button', { name: new RegExp(`^${fixture.schedule.name}`) }).click();
      const panelEditor = page.getByTestId('automations-schedule-panel-editor');
      await panelEditor.getByRole('button', { name: 'Open in full page' }).click();
      await expect(page).toHaveURL(
        new RegExp(`/automations\\?schedule=${fixture.schedule.id}(&|$)`),
      );
      await expect(page.getByTestId('app-pane')).not.toHaveAttribute('inert');
      const form = page.getByRole('form', { name: 'Edit schedule' });
      await expect(form).toBeVisible({ timeout: 15_000 });
      const renamed = `${fixture.schedule.name} kept`;
      await form.locator('#schedule-name').fill(renamed);

      const leave = page.getByRole('dialog', { name: 'Leave without saving?' });
      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(leave).toBeVisible();
      await leave.getByRole('button', { name: 'Keep editing' }).click();
      await expect(leave).toBeHidden();
      await expect(form).toBeVisible();
      await expect(form.locator('#schedule-name')).toHaveValue(renamed);

      await page.goBack();
      await expect(leave).toBeVisible();
      await leave.getByRole('button', { name: 'Keep editing' }).click();
      await expect(form).toBeVisible();

      await page.getByRole('button', { name: 'Back to automations' }).click();
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && response.url().includes('/api/schedules/'),
      );
      await leave.getByRole('button', { name: 'Save and leave' }).click();
      expect((await saved).ok()).toBeTruthy();
      await expect(form).toBeHidden();

      const panelAfter = await openAutomations(page);
      await expect(
        panelAfter.locator(`[data-automation-id="${fixture.schedule.id}"]`),
      ).toContainText(renamed, { timeout: 15_000 });
    } finally {
      await fixture.cleanup();
    }
  });
});
