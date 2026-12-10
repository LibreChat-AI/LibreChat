import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { RetentionMode } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { GenerationJobMetadata } from '~/types';
import { applyForcedRetention, applyResumeRetention } from './retention';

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
    const laterFile = randomUUID();
    const laterDeadline = new Date(Date.now() + 180 * 86400000);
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
    await Conversation.create({
      user: userId,
      conversationId: randomUUID(),
      title: 'Retained fork',
      endpoint: 'openAI',
      isTemporary: false,
      files: [laterFile],
      expiredAt: laterDeadline,
    });
    await Message.updateOne(
      { messageId },
      { $set: { files: [{ file_id: shared }, { file_id: unshared }, { file_id: laterFile }] } },
    );
    for (const file_id of [shared, unshared, laterFile]) {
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
    expect((await File.findOne({ file_id: laterFile }).lean())?.expiredAt).toEqual(laterDeadline);
    const metadata: GenerationJobMetadata = { userId, responseMessageId: sibling };
    const updateMetadata = jest.fn();
    await applyResumeRetention(
      { user: { id: userId }, config: { interfaceConfig: ctx.interfaceConfig } },
      conversationId,
      conversationId,
      { createdAt: 1, metadata },
      store,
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

it('leaves an upload that a holder marked undated when a chat becomes temporary @scenario:conversion-leaves-a-marked-upload-alone', async () => {
  const server = await MongoMemoryServer.create();
  try {
    await mongoose.connect(server.getUri());
    const { Conversation, Message, File } = createModels(mongoose);
    const store = createMethods(mongoose);
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const ctx = { userId, interfaceConfig: { retentionMode: RetentionMode.EPHEMERAL } };
    const marked = randomUUID();
    const plain = randomUUID();
    const mark = new Date(Date.now() + 86400000);
    await Conversation.create({
      user: userId,
      conversationId,
      endpoint: 'openAI',
      title: 'Before conversion',
    });
    await Message.create({
      user: userId,
      conversationId,
      messageId,
      text: 'upload',
      isCreatedByUser: true,
      files: [{ file_id: marked }, { file_id: plain }],
    });
    for (const [file_id, retentionHold] of [
      [marked, mark],
      [plain, undefined],
    ] as const) {
      await File.create({
        user: userId,
        file_id,
        context: 'message_attachment',
        filename: 'upload',
        filepath: 'upload.txt',
        type: 'text/plain',
        bytes: 1,
        retentionHold,
      });
    }

    const deadline = await applyForcedRetention(store, { ctx, conversationId, messageId });

    expect(deadline).toBeInstanceOf(Date);
    const held = await File.findOne({ file_id: marked }).select('+retentionHold').lean();
    expect(held?.expiredAt ?? null).toBeNull();
    expect(held?.retentionHold).toEqual(mark);
    expect((await File.findOne({ file_id: plain }).lean())?.expiredAt).toEqual(deadline);
  } finally {
    await mongoose.disconnect();
    await server.stop();
  }
});
