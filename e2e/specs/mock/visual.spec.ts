import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  requestJson,
  NEW_CHAT_PATH,
  getAccessToken,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from './helpers';

/** What the model drew: a page in a frame of its own, inside our page on the artifact address. */
const wheel = (page: Page) => {
  const figure = page.getByRole('figure', { name: 'E2E wheel' });
  return { figure, drawing: figure.frameLocator('iframe').frameLocator('iframe') };
};

async function turn(page: Page): Promise<void> {
  const { drawing } = wheel(page);
  await drawing.getByRole('button', { name: 'Turn' }).click();
  await expect(drawing.locator('output')).toHaveText('1');
}

test('a visual that the model draws works in the chat, after a reload and in a shared chat', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await sendMessageAndWaitForCompletion(page, 'E2E_CUSTOM_VISUAL');
  await turn(page);
  await page.reload();
  await turn(page);

  const id = new URL(page.url()).pathname.split('/').pop();
  const { shareId } = await requestJson<{ shareId: string }>(page, {
    path: `/api/share/${id}`,
    method: 'POST',
    body: {},
    token: await getAccessToken(page),
  });
  await page.goto(`/share/${shareId}`);
  await turn(page);

  /** Without a place to run it, as after the capability is taken away, people read its sentence. */
  await page.route('**/api/share/*/config*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), customVisuals: undefined },
    });
  });
  await page.reload();
  await expect(wheel(page).figure.getByText('Each turn counts.')).toBeVisible();
  await expect(wheel(page).figure.locator('iframe')).toHaveCount(0);
});
