import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { RetentionMode } from 'librechat-data-provider';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { PlaygroundChange } from 'librechat-data-provider';
import { createPlaygroundMethods } from './playground';
import { createShareMethods } from './share';
import { createModels } from '../models';

describe.each(['standalone', 'replica set'])('playground on %s', (topology) => {
  let server: MongoMemoryReplSet | MongoMemoryServer;
  const scope = { user: 'owner', conversationId: randomUUID() };
  const methods = createPlaygroundMethods(mongoose);
  const insert = (): PlaygroundChange => ({
    action: 'insert',
    parentMessageId: 'root',
    role: 'assistant',
    text: 'Manual text',
    requestId: randomUUID(),
    revision: null,
  });
  async function change(input: PlaygroundChange, fence = async () => {}) {
    return methods.changePlayground(scope, input, 2, fence);
  }
  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(server.getUri());
    createModels(mongoose);
  }, 60000);
  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });
  beforeEach(async () => {
    await Promise.all(
      ['Message', 'Conversation', 'SharedLink'].map((name) => mongoose.models[name].deleteMany({})),
    );
    await mongoose.models.Conversation.create({ ...scope, endpoint: 'agents' });
  });

  it('applies forced retention only to an admitted write and preserves its retry', async () => {
    const input = insert();
    const expiredAt = new Date(Date.now() + 3600000);
    const retain = jest.fn().mockResolvedValue(expiredAt);
    const submit = (value: PlaygroundChange) =>
      methods.changePlayground(scope, value, 2, async () => {}, retain);
    expect(await submit(input)).toBeNull();
    await mongoose.models.Message.create({ ...scope, messageId: 'root' });
    expect(await submit({ ...input, revision: randomUUID() })).toEqual({
      code: 'playground_stale',
    });
    expect(retain).not.toHaveBeenCalled();
    const result = await submit(input);
    if (!result || !('messageId' in result)) throw new Error('Expected inserted row');
    expect(
      await mongoose.models.Message.findOne({ ...scope, messageId: result.messageId }),
    ).toMatchObject({
      expiredAt,
      isTemporary: true,
    });
    expect(await submit(input)).toEqual(result);
    expect(retain).toHaveBeenCalledTimes(1);
  });

  it('inserts above sibling regenerations, preserves shared edges and deduplicates retries', async () => {
    const Message = mongoose.models.Message;
    const rows = await Message.insertMany([
      { ...scope, messageId: 'root' },
      { ...scope, messageId: 'a', parentMessageId: 'root' },
      { ...scope, messageId: 'b', parentMessageId: 'root' },
      { ...scope, messageId: 'leaf', parentMessageId: 'a' },
    ]);
    await mongoose.models.SharedLink.create({
      ...scope,
      shareId: 'existing',
      messages: rows.map((row) => row._id),
    });
    const input = insert();
    const result = await change(input);
    if (!result || !('messageId' in result)) throw new Error('Expected inserted row');
    expect(await change(input)).toEqual(result);
    expect(await change(insert())).toEqual({ code: 'playground_stale' });
    expect(
      await Message.distinct('messageId', { ...scope, parentMessageId: result.messageId }),
    ).toEqual(expect.arrayContaining(['a', 'b']));
    expect(await Message.countDocuments(scope)).toBe(5);
    expect(await Message.findOne({ ...scope, messageId: result.messageId })).toMatchObject({
      isUserSubmitted: true,
      isCreatedByUser: false,
      tokenCount: 2,
      parentMessageId: 'root',
    });
    const published = await createShareMethods(mongoose).getSharedMessages('existing');
    expect(published?.messages).toHaveLength(4);
    const [root, a, b, leaf] = published!.messages;
    expect(a.parentMessageId).toBe(root.messageId);
    expect(b.parentMessageId).toBe(root.messageId);
    expect(leaf.parentMessageId).toBe(a.messageId);
    expect(published!.messages.some((message) => message.text === 'Manual text')).toBe(false);
    expect(await mongoose.connection.collection('transactions').countDocuments()).toBe(0);
  });

  it('rolls every private and public edit back if the final fence fails', async () => {
    await mongoose.models.Message.create({ ...scope, messageId: 'root' });
    let calls = 0;
    await expect(
      change(insert(), async () => {
        if (++calls === 2) throw new Error('Lease expired');
      }),
    ).rejects.toThrow('Lease expired');
    expect(await mongoose.models.Message.countDocuments(scope)).toBe(1);
    expect((await methods.getPlayground(scope))?.revision).toBeNull();
  });

  it('allows role correction only on an unshared manually added turn', async () => {
    const row = await mongoose.models.Message.create({
      ...scope,
      messageId: 'root',
      playgroundOrigin: true,
      isUserSubmitted: true,
    });
    const share = await mongoose.models.SharedLink.create({
      ...scope,
      shareId: 'existing',
      messages: [row._id],
    });
    const edit: PlaygroundChange = {
      ...insert(),
      action: 'correct',
      messageId: 'root',
      role: 'user',
    };
    expect(await change(edit)).toEqual({ code: 'playground_shared' });
    await share.deleteOne();
    expect(await change(edit)).toEqual({ messageId: 'root' });
    expect(await mongoose.models.Message.findById(row._id)).toMatchObject({
      sender: 'User',
      isCreatedByUser: true,
      text: 'Manual text',
    });
  });

  it('appends at a leaf without changing its parent or neighboring branch', async () => {
    await mongoose.models.Message.insertMany([
      { ...scope, messageId: 'root' },
      { ...scope, messageId: 'leaf', parentMessageId: 'root' },
      { ...scope, messageId: 'alternative', parentMessageId: 'root' },
    ]);
    const input = { ...insert(), action: 'insert' as const, parentMessageId: 'leaf' };
    const result = await change(input);
    if (!result || !('messageId' in result)) throw new Error('Expected inserted row');
    expect(
      await mongoose.models.Message.findOne({ ...scope, messageId: result.messageId }),
    ).toMatchObject({ parentMessageId: 'leaf' });
    expect(
      await mongoose.models.Message.countDocuments({ ...scope, parentMessageId: 'root' }),
    ).toBe(2);
  });

  it('refuses attempts to correct an ordinary message or insert after a missing or expired parent', async () => {
    await mongoose.models.Message.create({ ...scope, messageId: 'root' });
    expect(await change({ ...insert(), action: 'correct', messageId: 'root' })).toBeNull();
    expect(await change({ ...insert(), action: 'insert', parentMessageId: 'unknown' })).toBeNull();
    await mongoose.models.Message.updateOne(scope, { expiredAt: new Date(0) });
    expect(await change(insert())).toBeNull();
    expect((await methods.getPlayground(scope))?.revision).toBeNull();
  });

  it('rejects concurrent edits of the same starting revision without leaving duplicate children', async () => {
    await mongoose.models.Message.create({ ...scope, messageId: 'root' });
    const result = await Promise.all([change(insert()), change(insert())]);
    expect(result.filter((item) => item && 'messageId' in item)).toHaveLength(1);
    expect(result).toContainEqual({ code: 'playground_stale' });
    expect(
      await mongoose.models.Message.countDocuments({ ...scope, parentMessageId: 'root' }),
    ).toBe(1);
  });

  it('never gives an inserted turn more time than its conversation or parent', async () => {
    const expiry = new Date(Date.now() + 60_000);
    await mongoose.models.Conversation.updateOne(scope, { expiredAt: expiry, isTemporary: true });
    await mongoose.models.Message.create({
      ...scope,
      messageId: 'root',
      expiredAt: new Date(expiry.getTime() + 30_000),
    });
    const result = await methods.changePlayground(
      scope,
      insert(),
      2,
      async () => {},
      undefined,
      undefined,
      { retentionMode: RetentionMode.ALL, generalChatRetention: 72 },
    );
    if (!result || !('messageId' in result)) throw new Error('Expected inserted row');
    expect(
      await mongoose.models.Message.findOne({ ...scope, messageId: result.messageId }),
    ).toMatchObject({ expiredAt: expiry, isTemporary: true });
  });

  it.each([false, true])(
    'uses all-data retention for a legacy insert (temporary=%s)',
    async (temporary) => {
      const config = {
        retentionMode: RetentionMode.ALL,
        generalChatRetention: 72,
        temporaryChatRetention: 4,
      };
      await mongoose.models.Conversation.updateOne(scope, { isTemporary: temporary });
      await mongoose.models.Message.create({ ...scope, messageId: 'root' });
      const input = insert();
      const publish = () =>
        methods.changePlayground(scope, input, 2, async () => {}, undefined, undefined, config);
      const before = Date.now();
      const result = await publish();
      if (!result || !('messageId' in result)) throw new Error('Expected inserted row');
      const read = () =>
        mongoose.models.Message.findOne({ ...scope, messageId: result.messageId })
          .lean<{ isTemporary: boolean; expiredAt: Date }>()
          .orFail();
      const row = await read();
      const ttl = (temporary ? 4 : 72) * 3600000;
      expect(row.isTemporary).toBe(temporary);
      expect(row.expiredAt.getTime()).toBeGreaterThanOrEqual(before + ttl);
      expect(row.expiredAt.getTime()).toBeLessThanOrEqual(Date.now() + ttl);
      expect(await publish()).toEqual(result);
      expect((await read()).expiredAt).toEqual(row.expiredAt);
      const revision = (await methods.getPlayground(scope))?.revision ?? null;
      const correction = {
        action: 'correct' as const,
        messageId: result.messageId,
        revision,
        requestId: randomUUID(),
        role: 'user' as const,
        text: 'Corrected text',
      };
      expect(
        await methods.changePlayground(
          scope,
          correction,
          2,
          async () => {},
          undefined,
          undefined,
          config,
        ),
      ).toEqual(result);
      expect(await read()).toMatchObject({ sender: 'User', expiredAt: row.expiredAt });
    },
  );

  it('rejects reusing a request id for different content and stores no content in the receipt', async () => {
    await mongoose.models.Message.create({ ...scope, messageId: 'root' });
    const input = insert();
    await change(input);
    expect(await change({ ...input, text: 'Different content' })).toEqual({
      code: 'playground_stale',
    });
    const conversation =
      await mongoose.models.Conversation.findOne(scope).select('+playgroundReceipt');
    const receipt = conversation.playgroundReceipt.toObject();
    expect(receipt.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(receipt)).not.toContain(input.text);
    expect(Object.keys(receipt).sort()).toEqual([
      'action',
      'base',
      'digest',
      'messageId',
      'requestId',
      'target',
    ]);
  });
});
