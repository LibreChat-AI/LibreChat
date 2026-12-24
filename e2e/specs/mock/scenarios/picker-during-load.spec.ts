import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, modelSelectorTrigger } from '../helpers';
import { expect, test } from '../fixtures';

/**
 * A new chat settles only once the reader's permissions answer, and settling hands the message
 * box its focus. Until then the header is already usable, so holding that answer opens the
 * window a slow machine leaves between the first paint and the settled chat.
 */

test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false });

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message input' });

async function holdRoles(page: Page) {
  const held = Promise.withResolvers<void>();
  await page.route('**/api/roles/**', async (route) => {
    await held.promise;
    await route.continue();
  });
  return held.resolve;
}

test.describe('a chat that is still loading', () => {
  for (const { name, url } of [
    { name: 'a new chat', url: NEW_CHAT_PATH },
    { name: 'a prompt link', url: `${NEW_CHAT_PATH}?prompt=Draft%20from%20a%20link` },
  ]) {
    test(`keeps the model picker open while ${name} settles behind it @scenario:picker-during-load`, async ({
      page,
    }) => {
      const [endpoint] = MOCK_ENDPOINTS;
      const release = await holdRoles(page);
      await page.goto(url);

      const trigger = modelSelectorTrigger(page);
      await trigger.click();
      const option = page.getByRole('treeitem', { name: endpoint.label });
      await expect(option).toBeVisible();
      await expect(trigger).toHaveAttribute('aria-busy', 'true');

      release();
      await expect(trigger).not.toHaveAttribute('aria-busy', 'true');
      if (url !== NEW_CHAT_PATH) {
        await expect(composer(page)).toHaveValue('Draft from a link');
      }
      await expect(page.getByRole('combobox', { name: 'Search models' })).toBeFocused();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(option).toBeVisible();
    });
  }

  test('gives the message box focus when nothing was opened @scenario:picker-during-load', async ({
    page,
  }) => {
    const release = await holdRoles(page);
    await page.goto(NEW_CHAT_PATH);
    await expect(modelSelectorTrigger(page)).toHaveAttribute('aria-busy', 'true');

    release();
    await expect(composer(page)).toBeFocused();
  });
});
