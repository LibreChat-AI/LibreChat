import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { deleteConversations, deleteMessagesByConversation, withMongo } from '../db';
import { getAccessToken, NEW_CHAT_PATH } from '../helpers';

test('imported conversations sort by last activity @scenario:import-activity', async ({ page }) => {
  await page.goto(NEW_CHAT_PATH);
  const headers = { Authorization: `Bearer ${await getAccessToken(page)}` };
  const suffix = randomUUID();
  const garden = `Garden plan ${suffix}`;
  const trip = `Packing list ${suffix}`;
  const now = Math.floor(Date.now() / 1000);
  const chats = [
    { title: garden, create_time: now - 60, update_time: now },
    { title: trip, create_time: now - 30, update_time: now - 30 },
  ].map((chat) => ({
    ...chat,
    mapping: {
      root: {
        parent: null,
        message: {
          author: { role: 'user' },
          create_time: chat.create_time,
          content: { content_type: 'text', parts: ['Make a list'] },
        },
      },
    },
  }));

  try {
    const imported = await page.request.post('/api/convos/import', {
      headers,
      multipart: {
        file: {
          name: 'conversations.json',
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify(chats)),
        },
      },
    });
    expect(imported.status(), await imported.text()).toBe(201);

    const list = await page.request.get('/api/convos?limit=100', { headers });
    expect(list.status()).toBe(200);
    const { conversations }: { conversations: { title: string }[] } = await list.json();
    const titles = conversations
      .map((chat) => chat.title)
      .filter((title) => title.endsWith(suffix));
    expect(titles).toEqual([garden, trip]);
  } finally {
    const ids = await withMongo((db) =>
      db
        .collection('conversations')
        .distinct<string>('conversationId', { title: { $in: [garden, trip] } }),
    );
    await deleteMessagesByConversation(ids);
    await deleteConversations(ids);
  }
});
