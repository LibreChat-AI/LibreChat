import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  requestJson,
  sendMessage,
} from '../helpers';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import { withMongo } from '../db';

/** `e2e-http` is left off the lane's allowlist, so none of its tools ever load. */
const UNREACHABLE_TOOL = 'echo_mcp_e2e-http';
const HEADLINE = 'This request could not be completed.';
const PROVIDER_HEADLINE = /could not complete this request/;

async function expectHostFailure(page: Page) {
  await expect(page.getByText(HEADLINE)).toBeVisible({ timeout: 30000 });
  await expect(page.getByText(PROVIDER_HEADLINE)).toHaveCount(0);
  await expect(page.getByText(/is configured to use MCP tools/)).toBeVisible();
}

test('a turn LibreChat refused names no model provider @scenario:host-failure-names-no-provider', async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const token = await getAccessToken(page);
  const { id } = await requestJson<{ id: string }>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName('E2E Host Failure'),
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  try {
    await withMongo((db) =>
      db.collection('agents').updateOne({ id }, { $set: { tools: [UNREACHABLE_TOOL] } }),
    );
    await page.goto(`${NEW_CHAT_PATH}?agent_id=${encodeURIComponent(id)}`, { timeout: 15000 });
    await sendMessage(page, 'use your tool');
    await expectHostFailure(page);

    await expect(page).toHaveURL(/\/c\/(?!new)/);
    const conversationId = new URL(page.url()).pathname.split('/').pop();
    await page.reload();
    await expectHostFailure(page);

    const { shareId } = await requestJson<{ shareId: string }>(page, {
      path: `/api/share/${conversationId}`,
      token: await getAccessToken(page),
      method: 'POST',
      body: {},
    });
    await page.goto(`/share/${shareId}`);
    await expectHostFailure(page);
  } finally {
    await cleanupAgent(page, id);
  }
});
