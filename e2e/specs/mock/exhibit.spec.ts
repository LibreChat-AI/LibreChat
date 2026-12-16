import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from './agents.helpers';
import {
  MOCK_ENDPOINTS,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessageAndWaitForCompletion,
} from './helpers';
import { cleanupAgent, selectAgent, uniqueAgentName } from './agents.helpers';

const TITLE = 'Garden report';
const heading = (text: string) =>
  `<!doctype html><link rel="stylesheet" href="style.css"><h1>${text}</h1>`;

const callPrompt = (name: string, args: object) =>
  `E2E_ARTIFACT_CALL:${JSON.stringify({ name, args })}`;

const panel = (page: Page) => page.getByRole('region', { name: TITLE });
/**
 * The page a model wrote, in the frame without an origin inside of the frame that isolates it.
 * Until it is there, the panel also has the frames of its preview, which have no address.
 */
const content = (page: Page) =>
  page.frameLocator(`section:has(h2:text-is("${TITLE}")) iframe[src]`).frameLocator('iframe');
const row = (page: Page, version: number) =>
  messagesView(page).getByRole('button', { name: new RegExp(`${TITLE}.*Version ${version}`) });

async function publishedId(page: Page, token: string): Promise<string> {
  const { data } = await requestJson<{ data: { artifactId: string; title: string }[] }>(page, {
    path: '/api/artifacts',
    token,
  });
  const found = data.find(({ title }) => title === TITLE);
  if (!found) throw new Error('The artifact was not saved');
  return found.artifactId;
}

test('an artifact opens beside the chat, follows its updates and is there after a reload', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName('Artifact author'),
      tools: ['artifact_tools'],
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  try {
    await selectAgent(page, agent.name ?? '');

    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', {
        title: TITLE,
        kind: 'html',
        files: [
          { path: 'index.html', content: heading('First half') },
          { path: 'style.css', content: 'h1 { color: rgb(1, 2, 3) }' },
        ],
      }),
    );
    /** It opens by itself, from its own files, and leaves the focus where it was. */
    await expect(content(page).locator('h1')).toHaveText('First half');
    await expect(content(page).locator('h1')).toHaveCSS('color', 'rgb(1, 2, 3)');
    await expect(panel(page).getByRole('heading', { name: TITLE })).not.toBeFocused();
    await expect(row(page, 1)).toHaveAttribute('aria-expanded', 'true');

    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('update_artifact', {
        artifact_id: await publishedId(page, token),
        base_version: 1,
        edits: [{ path: 'index.html', old_text: 'First half', new_text: 'Full year' }],
      }),
    );
    await expect(content(page).locator('h1')).toHaveText('Full year');
    await expect(panel(page).getByRole('button', { name: 'Version 2' })).toBeVisible();

    /** A saved chat shows the rows alone, and asks for an artifact when one is opened. */
    const asked: string[] = [];
    page.on('request', (request) => {
      if (/\/api\/artifacts\/.+\/view$/.test(request.url())) asked.push(request.url());
    });
    await page.reload();
    await expect(row(page, 2)).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    expect(asked).toEqual([]);
    await row(page, 1).click();
    await expect(content(page).locator('h1')).toHaveText('First half');
    await expect(panel(page).getByRole('heading', { name: TITLE })).toBeFocused();
    expect(asked).toHaveLength(1);
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 1)).toBeFocused();
  } finally {
    await cleanupAgent(page, agent.id);
  }
});
