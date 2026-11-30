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
    const action = thread.getByRole('button', { name: 'Delete message' }).first();
    await action.focus();
    await action.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Delete message' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(action).toBeFocused();
    await action.press('Enter');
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
