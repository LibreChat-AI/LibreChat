import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessage,
} from '../helpers';

/**
 * The fake model calls the real OpenAI image tools for `E2E_OAI_IMAGE:<action>:<mode>:<label>`,
 * and `IMAGE_GEN_OAI_BASEURL` points at `e2e/setup/fake-flux-server.js`, which answers with an
 * image URL instead of base64 and records each request and whether it carried the API key.
 */

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

const IMAGE_TOOLS = ['image_gen_oai', 'image_edit_oai'];
const SERVER = `http://127.0.0.1:${process.env.E2E_FLUX_PORT || '8794'}`;

type ImageRequest = { method: string; path: string; host: string; hasKey: boolean };

const uniqueLabel = () => `img${Date.now().toString(36)}`;

/** Creates an agent with both image tools, selects it and hands it to `run`. */
async function withImageAgent(page: Page, run: () => Promise<void>) {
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
    await form.getByRole('button', { name: 'Select Agent' }).click();
    await run();
  } finally {
    await cleanupAgent(page, agent.id);
  }
}

async function ask(page: Page, request: string, reply: string) {
  const response = await sendMessage(page, `E2E_OAI_IMAGE:${request}`);
  expect(response.ok()).toBeTruthy();
  await expect(messagesView(page).getByText(reply)).toBeVisible({ timeout: 30000 });
}

/** The pixel widths of the generated images the chat has loaded, oldest first. */
function imageWidths(page: Page) {
  return messagesView(page)
    .locator('img[src*="/images/"]:visible')
    .evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth));
}

async function serverRequests(request: APIRequestContext, label: string): Promise<ImageRequest[]> {
  const response = await request.get(`${SERVER}/__requests?label=${label}`);
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { requests: ImageRequest[] }).requests;
}

test('an image the server returns as a URL appears in the chat, when generated and when edited @scenario:image-url-generate-and-edit', async ({
  page,
  request,
}) => {
  const label = uniqueLabel();
  await withImageAgent(page, async () => {
    await ask(page, `generate:url:${label}`, `E2E image generate done for ${label}.`);
    await expect.poll(() => imageWidths(page)).toEqual([8]);
    await ask(page, `edit:url:${label}`, `E2E image edit done for ${label}.`);
    await expect.poll(() => imageWidths(page)).toEqual([8, 16]);
    await page.reload();
    await expect.poll(() => imageWidths(page)).toEqual([8, 16]);
  });

  const downloads = (await serverRequests(request, label)).filter(
    (entry) => entry.method === 'GET',
  );
  expect(downloads).toHaveLength(2);
  expect(downloads.some((entry) => entry.hasKey)).toBe(false);
});

test('an image URL on another private address shows no image and is never requested @scenario:image-url-private-address-refused', async ({
  page,
  request,
}) => {
  const label = uniqueLabel();
  await withImageAgent(page, async () => {
    await ask(page, `generate:foreign:${label}`, `E2E image generate refused for ${label}.`);
    await expect.poll(() => imageWidths(page)).toEqual([]);
  });

  const requests = await serverRequests(request, label);
  expect(requests.filter((entry) => entry.method === 'GET')).toHaveLength(0);
});
