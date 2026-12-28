import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint, sendMessage } from './helpers';
import { expect, test } from './fixtures';

const ROLE = '**/api/roles/USER';

/** Answers the user's role with a server error until the returned function is called. */
async function failRole(page: Page): Promise<() => void> {
  let failing = true;
  await page.route(ROLE, (route) =>
    failing
      ? route.fulfill({ status: 500, json: { message: 'Failed to retrieve role' } })
      : route.fallback(),
  );
  return () => {
    failing = false;
  };
}

test.describe('a chat whose role request failed', () => {
  test('a new chat says so and can be used once Retry succeeds', async ({ page }) => {
    const recover = await failRole(page);
    await page.goto(NEW_CHAT_PATH);
    const alert = page.getByRole('alert').filter({ hasText: 'Could not load this chat' });
    await expect(alert).toBeVisible();

    recover();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(alert).toHaveCount(0);
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    expect((await sendMessage(page, 'Sent after the role loaded')).ok()).toBeTruthy();
  });

  test('a saved chat says so and opens once Retry succeeds', async ({ page }) => {
    await page.goto(NEW_CHAT_PATH);
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    expect((await sendMessage(page, 'Saved before the role failed')).ok()).toBeTruthy();
    await expect(page).toHaveURL(/\/c\/(?!new)[^/]+$/);

    const recover = await failRole(page);
    await page.reload();
    const alert = page.getByRole('alert').filter({ hasText: 'Could not load this chat' });
    await expect(alert).toBeVisible();

    recover();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(alert).toHaveCount(0);
    await expect(
      page.locator('.message-render').getByText('Saved before the role failed'),
    ).toBeVisible();
  });
});
