import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import {
  fetchJson,
  requestJson,
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';

type Switches = { allow_parameter_overrides?: boolean; allow_caller_instructions?: boolean };

const line = (page: Page, name: string) =>
  page.getByText(`${name} does not use this project's instructions.`, { exact: true });
const effort = (page: Page) => page.getByTestId('composer-thinking-button');

test.describe('what the people who use an agent may change', () => {
  test('the owner closes both switches, and the chat follows @scenario:agent-caller-switches', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const name = uniqueAgentName('E2E Callers');
    let agentId: string | undefined;
    let projectId: string | undefined;

    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      const token = await getAccessToken(page);
      const [{ label: provider, model }] = MOCK_ENDPOINTS;
      agentId = (
        await requestJson<AgentDetail>(page, {
          path: '/api/agents',
          token,
          method: 'POST',
          body: { name, provider, model, instructions: 'Keep this fixture deterministic.' },
        })
      ).id;
      projectId = (
        await requestJson<{ _id: string }>(page, {
          path: '/api/projects',
          token,
          method: 'POST',
          body: { name, instructions: 'Use metric units.' },
        })
      )._id;
      const chat = `${NEW_CHAT_PATH}?agent_id=${encodeURIComponent(agentId)}&projectId=${projectId}`;

      await page.goto(chat, { timeout: 10000 });
      await expect(effort(page)).toBeVisible();
      await expect(line(page, name)).toHaveCount(0);

      const form = await openAgentBuilder(page);
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name, exact: true }).click();
      await expect(form.getByLabel('Agent name')).toHaveValue(name);
      await form.getByRole('button', { name: 'Advanced', exact: true }).click();
      const group = form.getByRole('group', { name: 'People who use this agent may' });
      for (const label of ['Change model parameters', 'Add their own instructions']) {
        const toggle = group.getByRole('switch', { name: label, exact: true });
        await expect(toggle).toHaveAttribute('aria-checked', 'true');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-checked', 'false');
      }
      await form.getByRole('button', { name: 'Back to builder' }).click();
      await Promise.all([
        page.waitForResponse(
          (response) =>
            response.request().method() === 'PATCH' &&
            new URL(response.url()).pathname === `/api/agents/${agentId}` &&
            response.ok(),
          { timeout: 30000 },
        ),
        form.getByRole('button', { name: 'Save', exact: true }).click(),
      ]);
      const path = `/api/agents/${encodeURIComponent(agentId)}/expanded`;
      expect(await fetchJson<Switches>(page, path, token)).toMatchObject({
        allow_parameter_overrides: false,
        allow_caller_instructions: false,
      });

      await page.goto(chat, { timeout: 10000 });
      await expect(line(page, name)).toBeVisible();
      await expect(effort(page)).toHaveCount(0);

      await sendMessageAndWaitForCompletion(page, 'Hello');
      await expect(page).toHaveURL(/\/c\/(?!new)/);
      await expect(line(page, name)).toBeVisible();

      await page.goto(`${NEW_CHAT_PATH}?agent_id=${encodeURIComponent(agentId)}`, {
        timeout: 10000,
      });
      await expect(page.getByTestId('text-input')).toBeVisible();
      await expect(line(page, name)).toHaveCount(0);
    } finally {
      const token = await getAccessToken(page);
      if (projectId) {
        await requestJson(page, { path: `/api/projects/${projectId}`, token, method: 'DELETE' });
      }
      await cleanupAgent(page, agentId);
    }
  });
});
