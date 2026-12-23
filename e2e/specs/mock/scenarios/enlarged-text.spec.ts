import { expect, test } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

test.describe('enlarged text', () => {
  test('the welcome screen clears the header and scrolls at 200% text @scenario:welcome-clears-header-at-200-percent', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 560 });
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () =>
        document.documentElement.style.setProperty('font-size', '200%', 'important'),
      );
    });
    await page.goto(NEW_CHAT_PATH);

    const greeting = page.locator('[data-chat-pane]').getByRole('heading', { level: 2 });
    const model = page.getByTestId('model-selector-button').filter({ visible: true });
    await expect(greeting).toBeVisible();
    await expect
      .poll(async () => {
        const header = await model.boundingBox();
        const title = await greeting.boundingBox();
        return header && title ? title.y - (header.y + header.height) : null;
      })
      .toBeGreaterThanOrEqual(0);

    const input = page.getByTestId('text-input');
    await input.fill('hello');
    const send = page.getByTestId('send-button');
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport({ ratio: 1 });
  });
});
