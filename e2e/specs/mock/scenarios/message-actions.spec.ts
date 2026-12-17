import { expect, test } from '@playwright/test';
import {
  NEW_CHAT_PATH,
  replyText,
  replyPrompt,
  messagesView,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';

const ENDPOINT = { label: 'Mock Provider A', model: 'mock-model-a' };

test.describe('message actions', () => {
  test('deleting an instruction keeps its reply after reload @scenario:delete-one-message', async ({
    page,
  }) => {
    const label = `delete-one-${Date.now()}`;
    await page.goto(NEW_CHAT_PATH);
    await selectMockEndpoint(page, ENDPOINT);
    const prompt = replyPrompt(label);
    expect((await sendMessageAndWaitForCompletion(page, prompt)).ok()).toBeTruthy();
    const thread = messagesView(page);
    const action = thread.getByRole('button', { name: 'More options' }).first();
    const menu = page.getByRole('menu', { name: 'More options' });
    const remove = menu.getByRole('menuitem', { name: 'Delete message' });
    await action.focus();
    await action.press('Enter');
    /** The menu takes the focus once it is open. A key pressed on a row before that is lost. */
    await expect(menu).toBeFocused();
    await remove.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Delete message' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(action).toBeFocused();
    await action.press('Enter');
    /** From the second opening on, the menu puts the focus on its first row. */
    await expect(menu.getByRole('menuitem', { name: 'Fork' })).toBeFocused();
    await remove.press('Enter');
    const deleted = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' && response.url().includes('/api/messages/'),
    );
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    expect((await deleted).status()).toBe(204);
    await expect(thread.getByText(prompt, { exact: true })).toHaveCount(0);
    await expect(page.locator('#prompt-textarea')).toBeFocused();
    await page.reload();
    await expect(thread.getByText(replyText(label), { exact: true })).toBeVisible();
    await expect(thread.getByText(prompt, { exact: true })).toHaveCount(0);
  });

  test.describe('touch and right-to-left layout', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
    test('opens message actions by touch and returns focus after cancellation', async ({
      page,
    }) => {
      await page.goto(NEW_CHAT_PATH);
      await selectMockEndpoint(page, ENDPOINT);
      expect(
        (await sendMessageAndWaitForCompletion(page, replyPrompt('touch-options'))).ok(),
      ).toBeTruthy();
      await page.evaluate(() => {
        document.documentElement.dir = 'rtl';
      });
      const more = messagesView(page).getByRole('button', { name: 'More options' }).last();
      await more.tap();
      const menu = page.getByRole('menu', { name: 'More options' });
      await expect(menu).toBeInViewport({ ratio: 1 });
      await menu.getByRole('menuitem', { name: 'Delete message' }).tap();
      await page
        .getByRole('dialog', { name: 'Delete message' })
        .getByRole('button', { name: 'Cancel' })
        .tap();
      await expect(more).toBeFocused();
    });
  });

  test('a finished reply offers a copy action that shows a focus ring on keyboard focus @scenario:message-actions-render', async ({
    page,
  }) => {
    const label = `actions-${Date.now()}`;
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, ENDPOINT);
    const response = await sendMessageAndWaitForCompletion(page, replyPrompt(label));
    expect(response.ok()).toBeTruthy();
    await expect(messagesView(page).getByText(replyText(label))).toBeVisible();

    const copy = messagesView(page).getByRole('button', { name: 'Copy to clipboard' }).last();
    await copy.focus();
    await expect(copy).toBeVisible();
    await expect(copy).toBeFocused();
    const ring = await copy.evaluate((node) => getComputedStyle(node).boxShadow);
    expect(ring).not.toBe('none');
  });
});
