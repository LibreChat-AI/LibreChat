import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { test, expect } from '@playwright/test';
import { syncMessages } from '@librechat/api';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { ThreadSyncClient } from '@librechat/api';
import { getMongoUri } from '../db';

test('a recovered reply carries its persisted conversation stamp @scenario:recovered-reply', async () => {
  const connection = new mongoose.Mongoose();
  await connection.connect(getMongoUri());
  const conversationId = randomUUID();
  const userId = new mongoose.Types.ObjectId().toString();
  try {
    const models = createModels(connection);
    await Promise.all(Object.values(models).map((model) => model.init()));
    const methods = createMethods(connection);
    const openai: ThreadSyncClient = {
      req: { user: { id: userId } },
      beta: { threads: { messages: { update: async () => ({}) } } },
    };
    const replies = await syncMessages(
      {
        saveMessage: async (_ctx, row) => (await models.Message.create(row)).toObject(),
        saveConvo: methods.saveConvo,
        addThreadMetadata: async () => {},
      },
      {
        openai,
        endpoint: 'assistants',
        thread_id: 'thread_recovered',
        conversationId,
        dbMessages: [],
        apiMessages: [
          {
            id: 'msg_recovered',
            role: 'assistant',
            created_at: 1,
            content: [{ type: 'text', text: { value: 'Recovered response', annotations: [] } }],
          },
        ],
      },
    );
    const stored = await models.Conversation.findOne({ conversationId, user: userId }).lean();
    expect(stored?.lastResponseAt).toBeInstanceOf(Date);
    expect(stored?.lastResponseMessageId).toBe(replies[0].messageId);
    expect(openai.req.resolvedConversation).toMatchObject({
      lastResponseAt: stored?.lastResponseAt,
      lastResponseMessageId: replies[0].messageId,
    });
  } finally {
    await connection.connection.collection('messages').deleteMany({ conversationId, user: userId });
    await connection.connection
      .collection('conversations')
      .deleteMany({ conversationId, user: userId });
    await connection.disconnect();
  }
});
