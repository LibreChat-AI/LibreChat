import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { openAgentBuilder } from './agents.helpers';

/**
 * Schedules are managed on the Automations page, which retired the Schedules side panel. Opens it
 * listing one trigger (schedules by default) and resolves once the page and its list are drawn.
 */
export async function openAutomations(page: Page, trigger = 'schedule'): Promise<Locator> {
  await page.goto(`/automations${trigger ? `?trigger=${encodeURIComponent(trigger)}` : ''}`, {
    timeout: 15_000,
  });
  const heading = page.getByRole('heading', { level: 1, name: 'Automations' });
  await expect(heading).toBeVisible({ timeout: 15_000 });
  // A focused page, as a person's is: React Query holds a failed query's retries while the
  // document has no focus, which reaching the page by address alone leaves it without.
  await heading.click();
  const list = page.getByRole('tabpanel', { name: 'Automations' });
  await expect(list).toBeVisible({ timeout: 15_000 });
  await expect(list.getByRole('status').filter({ hasText: 'Loading...' })).toHaveCount(0, {
    timeout: 15_000,
  });
  return page.locator('body');
}

/** The New automation button on the Automations page. */
export function newAutomation(page: Page): Locator {
  return page.getByTestId('automations-new');
}

/** Opens a new schedule's page through New automation; resolves to its form. */
export async function startSchedule(page: Page): Promise<Locator> {
  await newAutomation(page).click();
  await page.getByRole('menuitem', { name: 'Schedule', exact: true }).click();
  const form = page.getByRole('form', { name: 'New schedule' });
  await expect(form).toBeVisible();
  return form;
}

/**
 * Opens a new schedule's dialog from an agent's builder, the one place the dialog is still used:
 * the builder is too narrow for the page. Resolves to the dialog.
 */
export async function startAgentSchedule(page: Page, agentName: string): Promise<Locator> {
  const builder = await openAgentBuilder(page);
  await builder.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name: agentName }).click();
  await expect(builder.getByLabel('Agent name')).toHaveValue(agentName);
  await page.getByTestId('agent-automations').getByTestId('automations-new').click();
  await page.getByRole('menuitem', { name: 'Schedule', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New schedule' });
  await expect(dialog).toBeVisible();
  return dialog;
}
