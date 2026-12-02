import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getE2EUser } from '../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
  withMongo,
} from './db';
import { fetchJson, getAccessToken, messagesView } from './helpers';

for (const endpoint of ['assistants', 'azureAssistants']) {
  test(`keeps a saved ${endpoint} chat readable without offering it for generation`, async ({
    page,
  }) => {
    const { email } = getE2EUser();
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const text = `Saved reply from ${endpoint}`;
    try {
      await seedConversations(email, [
        { conversationId, title: `Archived ${endpoint} chat`, updatedAt: new Date() },
      ]);
      await seedMessages(email, conversationId, [
        {
          messageId,
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          text,
          isCreatedByUser: false,
          sender: 'Assistant',
        },
      ]);
      await withMongo(async (db) => {
        await Promise.all([
          db
            .collection('conversations')
            .updateOne({ conversationId }, { $set: { endpoint, model: 'gpt-4o' } }),
          db
            .collection('messages')
            .updateOne({ conversationId, messageId }, { $set: { endpoint } }),
        ]);
      });

      await page.goto(`/c/${conversationId}`);
      await expect(
        messagesView(page).getByTestId('message-body').getByText(text, { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/This conversation is read-only/)).toBeVisible();
      await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveCount(0);

      const token = await getAccessToken(page);
      const endpoints = await fetchJson<Record<string, unknown>>(page, '/api/endpoints', token);
      expect(endpoints).not.toHaveProperty(endpoint);
    } finally {
      await Promise.all([
        deleteConversations([conversationId]),
        deleteMessagesByConversation([conversationId]),
      ]);
    }
  });
}
