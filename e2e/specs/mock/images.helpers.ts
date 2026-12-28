import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import type { AgentDetail } from './agents.helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from './agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessage,
} from './helpers';

const IMAGE_TOOLS = ['image_gen_oai', 'image_edit_oai'];
const SERVER = `http://127.0.0.1:${process.env.E2E_FLUX_PORT || '8794'}`;

type ImageRequest = {
  method: string;
  path: string;
  host: string;
  hasKey: boolean;
  /** Set for an edit request: whether it named the pixels to change. */
  hasMask?: boolean;
};

export const uniqueLabel = () => `img${Date.now().toString(36)}`;

/** Creates an agent with both image tools, selects it and hands it to `run`. */
export async function withImageAgent(page: Page, run: () => Promise<void>) {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName('E2E Image Agent'),
      instructions: 'Make the image the test requests.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      tools: IMAGE_TOOLS,
    },
  });
  try {
    expect(agent.tools).toEqual(expect.arrayContaining(IMAGE_TOOLS));
    const form = await openAgentBuilder(page);
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name: agent.name }).click();
    await expect(form.getByLabel('Agent name')).toHaveValue(agent.name ?? '');
    await form.getByRole('button', { name: 'Select agent' }).click();
    await run();
  } finally {
    await cleanupAgent(page, agent.id);
  }
}

export async function ask(page: Page, request: string, reply: string) {
  const response = await sendMessage(page, `E2E_OAI_IMAGE:${request}`);
  expect(response.ok()).toBeTruthy();
  await expect(messagesView(page).getByText(reply)).toBeVisible({ timeout: 30000 });
}

export async function serverRequests(
  request: APIRequestContext,
  label: string,
): Promise<ImageRequest[]> {
  const response = await request.get(`${SERVER}/__requests?label=${label}`);
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { requests: ImageRequest[] }).requests;
}
