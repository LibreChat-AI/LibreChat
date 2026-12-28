import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openChatHistory, openConversationMenu } from './sidebar';
import { deleteConversations, seedConversations } from '../db';
import { NEW_CHAT_PATH, uniqueName } from '../helpers';
import { getE2EUser } from '../../../setup/user';

/** The seeded chats in the order the list shows them. */
const listed = (page: Page, ids: string[]) => () =>
  page
    .getByTestId('convo-item')
    .filter({ visible: true })
    .evaluateAll(
      (rows, wanted) =>
        rows
          .map((row) => row.getAttribute('data-conversation-id') ?? '')
          .filter((id) => wanted.includes(id)),
      ids,
    );

test('Undo from the keyboard reopens an archived chat at its old place in the list @scenario:archive-undo-reopens-in-place', async ({
  page,
}) => {
  test.setTimeout(90000);
  const now = Date.now();
  const chats = ['newer', 'archived', 'older'].map((name, index) => ({
    conversationId: randomUUID(),
    title: uniqueName(name),
    updatedAt: new Date(now - index * 60_000),
  }));
  const ids = chats.map(({ conversationId }) => conversationId);
  const id = ids[1];
  await seedConversations(getE2EUser().email, chats);

  try {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await openChatHistory(page);
    await expect.poll(listed(page, ids), { timeout: 20000 }).toEqual(ids);
    const row = page
      .getByTestId('convo-item')
      .and(page.locator(`[data-conversation-id="${id}"]`))
      .first();
    await row.click();
    await expect(page).toHaveURL(new RegExp(`/c/${id}(\\?|$)`));
    const drawer = page.locator('#mobile-drawer');
    await expect(drawer).toBeHidden();

    await openChatHistory(page);
    await openConversationMenu(row);
    await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
    await expect(page).toHaveURL(/\/c\/new(\?|$)/);
    await expect.poll(listed(page, ids)).toEqual([ids[0], ids[2]]);

    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await expect(undo).toBeVisible();
    await page.keyboard.press('F8');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(undo).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(page).toHaveURL(new RegExp(`/c/${id}(\\?|$)`));
    await expect(undo).toHaveCount(0);
    await openChatHistory(page);
    await expect.poll(listed(page, ids)).toEqual(ids);
  } finally {
    await deleteConversations(ids);
  }
});
