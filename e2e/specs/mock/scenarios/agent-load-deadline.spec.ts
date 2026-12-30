import type { AgentDetail } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  requestJson,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import { expect, test } from '../fixtures';

test('a chat stops waiting for an agent the server never answers about @scenario:unanswered-agent-request-offers-retry', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto(NEW_CHAT_PATH);
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token: await getAccessToken(page),
    method: 'POST',
    body: {
      name: uniqueAgentName('E2E Silent Agent'),
      instructions: 'Reply to the user.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  try {
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config: Record<string, unknown> = await response.json();
      await route.fulfill({ response, json: { ...config, clientLimits: { agentMs: 1000 } } });
    });
    let isAnswering = false;
    await page.route(`**/api/agents/${agent.id}`, async (route) => {
      if (isAnswering) await route.fallback();
    });
    await page.goto(`${NEW_CHAT_PATH}?agent_id=${encodeURIComponent(agent.id)}`);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('Are you there?');
    await expect(page.getByTestId('send-button')).toBeDisabled();

    const retry = page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible({ timeout: 20_000 });
    await expect(input).toHaveValue('Are you there?');

    isAnswering = true;
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(page.getByTestId('send-button')).toBeEnabled();
    const response = await sendMessageAndWaitForCompletion(page, 'Are you there?');
    expect(response.ok()).toBeTruthy();
  } finally {
    await cleanupAgent(page, agent.id);
  }
});
