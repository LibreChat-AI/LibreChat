import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { test, expect } from '@playwright/test';
import { createMethods, createModels } from '@librechat/data-schemas';
import {
  GenerationJobManagerClass,
  InMemoryEventTransport,
  InMemoryJobStore,
  createCompactionRetirement,
} from '@librechat/api';
import { getMongoUri } from '../db';

test('shutdown settles a saved compaction snapshot @scenario:compaction-retirement', async () => {
  const connection = new mongoose.Mongoose();
  await connection.connect(getMongoUri());
  const conversationId = randomUUID();
  const userId = randomUUID();
  try {
    await Promise.all(Object.values(createModels(connection)).map((model) => model.init()));
    const methods = createMethods(connection);
    const manager = new GenerationJobManagerClass();
    const store = new InMemoryJobStore();
    manager.configure({
      jobStore: store,
      eventTransport: new InMemoryEventTransport(),
      retireCompaction: createCompactionRetirement(methods),
    });
    const responseMessageId = randomUUID();
    const messageId = randomUUID();
    const { createdAt } = await manager.createJob(conversationId, userId, conversationId, {
      initialMetadata: { compact: true, responseMessageId, userMessage: { messageId } },
    });
    await methods.saveMessage(
      { userId },
      {
        conversationId,
        messageId: responseMessageId,
        parentMessageId: messageId,
        content: [{ type: 'think', think: 'Planning' }],
        unfinished: true,
        isCreatedByUser: false,
      },
      { snapshot: 'insert', snapshotOwner: { streamId: conversationId, createdAt } },
    );
    await manager.destroy();
    const [row] = await methods.getMessages({
      user: userId,
      conversationId,
      messageId: responseMessageId,
    });
    expect(row).toMatchObject({
      unfinished: false,
      error: true,
      parentMessageId: messageId,
      content: [
        { type: 'think', think: 'Planning' },
        { type: 'error', initiatedBy: 'user' },
      ],
    });
  } finally {
    await connection.connection.collection('messages').deleteMany({ conversationId, user: userId });
    await connection.disconnect();
  }
});
