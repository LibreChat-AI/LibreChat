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

async function openEditor(page: Page, name: string) {
  await openAutomations(page);
  const card = page.getByTestId('schedule-card').filter({ hasText: name });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('button', { name: 'Schedule options' }).click();
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const form = page.getByRole('form', { name: 'Edit schedule' });
  await expect(form).toBeVisible();
  return form;
}

test.describe('schedule editor page', () => {
  test('a schedule opens from Automations as a page, saves, and a new one starts there too @scenario:schedule-editor-opens-from-automations-and-saves', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seed(page);
    try {
      const form = await openEditor(page, fixture.schedule.name);
      await expect(page).toHaveURL(new RegExp(`[?&]schedule=${fixture.schedule.id}(&|$)`));
      const renamed = `${fixture.schedule.name} renamed`;
      await form.locator('#schedule-name').fill(renamed);
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && response.url().includes('/api/schedules/'),
      );
      await page.getByRole('button', { name: 'Save', exact: true }).first().click();
      expect((await saved).ok()).toBeTruthy();

      await page.getByRole('button', { name: 'Back to automations' }).click();
      await expect(page).not.toHaveURL(/[?&]schedule=/);
      await expect(page.getByTestId('schedule-card').filter({ hasText: renamed })).toBeVisible({
        timeout: 15_000,
      });

      await newAutomation(page).click();
      await page.getByRole('menuitem', { name: 'Schedule', exact: true }).click();
      await expect(page.getByRole('form', { name: 'New schedule' })).toBeVisible();
      await expect(page).toHaveURL(/[?&]schedule=new(&|$)/);
      await page.goBack();
      await expect(page.getByRole('form', { name: 'New schedule' })).toBeHidden();
    } finally {
      await fixture.cleanup();
    }
  });

  test('unsaved edits ask before leaving, and Save and leave stores them first @scenario:schedule-editor-asks-before-leaving-unsaved-edits', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const fixture = await seed(page);
    try {
      const form = await openEditor(page, fixture.schedule.name);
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
      await expect(page.getByTestId('schedule-card').filter({ hasText: renamed })).toBeVisible({
        timeout: 15_000,
      });
    } finally {
      await fixture.cleanup();
    }
  });
});
