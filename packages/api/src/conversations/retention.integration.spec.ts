import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { RetentionMode } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { GenerationJobMetadata } from '~/types';
import { applyForcedRetention, persistForcedTemporaryMetadata } from './retention';

it('shares one fixed deadline across a first edit, untouched history and a resumed turn @scenario:converted-resume', async () => {
  const server = await MongoMemoryServer.create();
  try {
    await mongoose.connect(server.getUri());
    const { Conversation, Message, File } = createModels(mongoose);
    const store = createMethods(mongoose);
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const sibling = randomUUID();
    const ctx = { userId, interfaceConfig: { retentionMode: RetentionMode.EPHEMERAL } };
    await Conversation.create({
      user: userId,
      conversationId,
      endpoint: 'openAI',
      title: 'Before conversion',
    });
    for (const id of [messageId, sibling]) {
      await Message.create({
        user: userId,
        conversationId,
        messageId: id,
        text: id,
        isCreatedByUser: true,
      });
    }
    const shared = randomUUID();
    const unshared = randomUUID();
    const fork = randomUUID();
    await Conversation.create({
      user: userId,
      conversationId: fork,
      endpoint: 'openAI',
      title: 'Permanent fork',
    });
    await Message.create({
      user: userId,
      conversationId: fork,
      messageId: randomUUID(),
      text: 'fork',
      isCreatedByUser: true,
      files: [{ file_id: shared }],
    });
    await Message.updateOne(
      { messageId },
      { $set: { files: [{ file_id: shared }, { file_id: unshared }] } },
    );
    for (const file_id of [shared, unshared]) {
      await File.create({
        user: userId,
        file_id,
        context: 'message_attachment',
        filename: 'upload',
        filepath: 'upload.txt',
        type: 'text/plain',
        bytes: 1,
      });
    }
    const deadline = await applyForcedRetention(store, { ctx, conversationId, messageId });
    expect(deadline).toBeInstanceOf(Date);
    expect((await File.findOne({ file_id: shared }).lean())?.expiredAt ?? null).toBeNull();
    expect((await File.findOne({ file_id: unshared }).lean())?.expiredAt).toEqual(deadline);
    const metadata: Pick<GenerationJobMetadata, 'isTemporary' | 'retentionExpiresAt'> = {};
    const updateMetadata = jest.fn();
    await persistForcedTemporaryMetadata(
      { config: { interfaceConfig: ctx.interfaceConfig } },
      { streamId: conversationId, createdAt: 1, deadline, metadata },
      { updateMetadata },
    );
    expect(updateMetadata).toHaveBeenCalledWith(
      conversationId,
      { isTemporary: true, retentionExpiresAt: deadline?.toISOString() },
      1,
    );
    const response = await store.saveMessage(
      { ...ctx, expiredAt: new Date(metadata.retentionExpiresAt!) },
      {
        user: userId,
        conversationId,
        messageId: randomUUID(),
        text: 'Resumed',
        isCreatedByUser: false,
      },
    );
    expect(response?.expiredAt).toEqual(deadline);
    await store.saveConvo(
      { ...ctx, expiredAt: new Date(Date.now() + 30 * 86400000) },
      { conversationId, title: 'Later write' },
    );
    expect((await Conversation.findOne({ conversationId }).lean())?.expiredAt).toEqual(deadline);
    expect(
      await Message.countDocuments({ conversationId, expiredAt: deadline, isTemporary: true }),
    ).toBe(3);
  } finally {
    await mongoose.disconnect();
    await server.stop();
  }
});
