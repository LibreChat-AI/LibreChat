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

/** Opens a new schedule in the Automations side panel editor; resolves to its form. */
export async function startSchedule(page: Page): Promise<Locator> {
  await newAutomation(page).click();
  await page.getByRole('menuitem', { name: 'Schedule', exact: true }).click();
  const form = page.getByRole('form', { name: 'New schedule' });
  await expect(form).toBeVisible();
  return form;
}

/**
 * Opens a new schedule's dialog from an agent's builder (retained until PR 3 moves Agent Builder
 * automations to the side panel). Resolves to the dialog.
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
