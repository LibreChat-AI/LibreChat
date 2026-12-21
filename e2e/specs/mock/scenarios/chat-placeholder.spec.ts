import { randomUUID } from 'node:crypto';
import { NEW_CHAT_PATH } from '../helpers';
import { expect, test } from '../fixtures';

test('German chat history translates only the default title @scenario:localized-chat-placeholder', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const placeholder = {
    conversationId: randomUUID(),
    title: 'New Chat',
    endpoint: 'openAI',
    createdAt: now,
    updatedAt: now,
  };
  const renamed = { ...placeholder, conversationId: randomUUID(), titleSetByUser: true };
  await page.route('**/api/convos*', async (route) => {
    const pinned = new URL(route.request().url()).searchParams.get('pinned') === 'true';
    await route.fulfill({
      json: { conversations: pinned ? [] : [placeholder, renamed], nextCursor: null },
    });
  });
  await page.addInitScript(() => localStorage.setItem('lang', JSON.stringify('de-DE')));
  await page.goto(NEW_CHAT_PATH);
  if (await page.evaluate(() => matchMedia('(max-width: 768px)').matches)) {
    await page.getByRole('button', { name: 'Seitenleiste öffnen' }).click();
  }

  const row = (id: string) => page.locator(`[data-conversation-id="${id}"]:visible`);
  await expect(
    row(placeholder.conversationId).getByRole('button', { name: 'Neuer Chat Konversation' }),
  ).toHaveText('Neuer Chat');
  await expect(row(renamed.conversationId)).toHaveText('New Chat');
});
