import { expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  messagesView,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';

/** How far a code block scrolls sideways, in pixels. */
const overflow = (code: Locator) =>
  code.evaluate((element) => {
    const box = element.parentElement as HTMLElement;
    return box.scrollWidth - box.clientWidth;
  });

test.use({ viewport: { width: 390, height: 844 } });

test('the wrap toggle wraps only its own code block @scenario:code-block-wraps-on-toggle', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  const response = await sendMessage(page, 'E2E_LONG_CODE_REPLY');
  expect(response.ok()).toBeTruthy();

  const view = messagesView(page);
  const blocks = view.locator('code.hljs');
  await expect(blocks.nth(1)).toContainText('librechat:latest', { timeout: 30_000 });
  const toggle = view.getByRole('button', { name: 'Wrap lines' }).first();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(await overflow(blocks.first())).toBeGreaterThan(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => overflow(blocks.first())).toBe(0);
  expect(await overflow(blocks.nth(1))).toBeGreaterThan(0);

  await toggle.click();
  await expect.poll(() => overflow(blocks.first())).toBeGreaterThan(0);
});
