import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { openAgentBuilder } from './agents.helpers';
import { openPanel } from './scenarios/panels';

/**
 * Automations live in the Automations side panel. Opens the panel and resolves once the list
 * has finished its initial load.
 */
export async function openAutomations(page: Page): Promise<Locator> {
  if (!page.url().includes('/c/')) {
    await page.goto('/c/new', { timeout: 15_000 });
  }
  await openPanel(page, 'automations', 'Automations');
  const panel = page.getByTestId('automations-panel');
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(panel.locator('[aria-busy="true"]')).toHaveCount(0, {
    timeout: 15_000,
  });
  return panel;
}

/** The New automation menu trigger in the Automations side panel. */
export function newAutomation(page: Page): Locator {
  return page.getByTestId('automations-create-menu');
}

/** Presses a New automation button and resolves to the new schedule's form. The button opens a
 *  menu when there is more than a schedule to create, and the form itself when there is not. */
export async function pickSchedule(page: Page, button: Locator): Promise<Locator> {
  await button.click();
  const choice = page.getByRole('menuitem', { name: 'Schedule', exact: true });
  const form = page.getByRole('form', { name: 'New schedule' });
  await expect(choice.or(form)).toBeVisible();
  if (await choice.isVisible()) {
    await choice.click();
  }
  await expect(form).toBeVisible();
  return form;
}

/** Opens a new schedule in the Automations side panel editor; resolves to its form. */
export async function startSchedule(page: Page): Promise<Locator> {
  return pickSchedule(page, newAutomation(page));
}

/**
 * Opens a new schedule in the Automations side panel from an agent's builder.
 * Resolves to the `New schedule` form.
 */
export async function startAgentSchedule(page: Page, agentName: string): Promise<Locator> {
  const builder = await openAgentBuilder(page);
  await builder.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name: agentName }).click();
  await expect(builder.getByLabel('Agent name')).toHaveValue(agentName);
  return pickSchedule(page, page.getByTestId('agent-automations').getByTestId('automations-new'));
}

/**
 * Opens an existing event subscription in the Automations side panel editor by navigating from
 * the agent's builder (`Manage`) and opening the matching row.
 */
export async function openAgentEventEditor(
  page: Page,
  agentName: string,
  rowText: string | RegExp = /pull request review/i,
): Promise<Locator> {
  const builder = await openAgentBuilder(page);
  await builder.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name: agentName }).click();
  await expect(builder.getByLabel('Agent name')).toHaveValue(agentName);
  const section = page.getByTestId('agent-automations');
  await section.scrollIntoViewIfNeeded();
  await section.getByTestId('agent-automations-manage').click();
  const panel = page.getByTestId('automations-panel');
  await expect(panel).toBeVisible({ timeout: 15_000 });
  const row = panel.locator('[data-automation-id]', { hasText: rowText }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.getByRole('button', { name: rowText }).first().click();
  const editor = page.getByTestId('automations-event-panel-editor');
  await expect(editor).toBeVisible({ timeout: 15_000 });
  return editor;
}
