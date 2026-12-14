import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { getAccessToken, requestJson } from './helpers';
import { openAutomations } from './automations.helpers';

const uniqueName = (prefix: string) => `${prefix} ${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

type AgentSummary = { id: string; name?: string };
type AgentList = { data?: AgentSummary[] };
type Schedule = { id: string; name: string };

async function ensureAgent(page: Page, token: string): Promise<AgentSummary> {
  const list = await requestJson<AgentList>(page, { path: '/api/agents?limit=1', token }).catch(
    () => ({}) as AgentList,
  );
  const existing = list.data?.[0];
  if (existing?.id) {
    return existing;
  }
  const name = uniqueName('E2E Agent');
  const agent = await requestJson<AgentSummary>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: { name, provider: 'Mock Provider A', model: 'mock-model-a' },
  });
  expect(agent.id).toBeTruthy();
  return agent;
}

async function seedSchedule(page: Page, token: string, agentId: string): Promise<Schedule> {
  const name = uniqueName('E2E Schedule');
  const schedule = await requestJson<Schedule>(page, {
    path: '/api/schedules',
    token,
    method: 'POST',
    body: {
      name,
      prompt: 'Summarize what happened today',
      agent_id: agentId,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: uniqueName('e2e-intent'),
    },
  });
  expect(schedule.id).toBeTruthy();
  return schedule;
}

test.describe('scheduled chats', () => {
  test('lists a schedule and toggles + deletes it in the Automations side panel', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto('/c/new', { timeout: 15000 });

    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);
    const schedule = await seedSchedule(page, token, agent.id);

    const panel = await openAutomations(page);
    const row = panel.locator(`[data-automation-id="${schedule.id}"]`);
    await expect(row).toBeVisible({ timeout: 15000 });

    // Survives a full reload (persisted through the real backend + DB).
    await page.reload();
    const reloadedPanel = await openAutomations(page);
    const reloadedRow = reloadedPanel.locator(`[data-automation-id="${schedule.id}"]`);
    await expect(reloadedRow).toBeVisible({ timeout: 15000 });

    // Turn off via the row More menu and verify state round-trips.
    await reloadedRow.hover();
    const more = reloadedRow.getByRole('button', { name: `More options: ${schedule.name}` });
    await more.click();
    await page.getByRole('menuitem', { name: 'Turn off' }).click();
    await expect(reloadedRow).toContainText('Off');

    // Delete via the row More menu + AlertDialog confirmation.
    await reloadedRow.hover();
    await more.click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();

    await expect(reloadedPanel.locator(`[data-automation-id="${schedule.id}"]`)).toHaveCount(0, {
      timeout: 15000,
    });
  });
});
