import mongoose from 'mongoose';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createMessageMethods, CLIENT_MESSAGE_SELECT } from './message';
import { buildRetentionVisibilityFilter } from '~/utils/retention';
import { playgroundPublication } from './playgroundPublication';
import { createSharedLinkModel } from '~/models/sharedLink';
import { createConversationModel } from '~/models/convo';
import { playgroundHistory } from './playgroundHistory';
import { tenantStorage } from '~/config/tenantContext';
import { createMessageModel } from '~/models/message';
import { playgroundStage } from './playgroundStage';
import { playgroundRows } from './playgroundRows';
import { createShareMethods } from './share';
import { LEASE_TTL_MS } from '~/utils/lease';

describe.each(['standalone', 'replica set'])('playground publication on %s', (topology) => {
  const instance = new mongoose.Mongoose();
  const Conversation = createConversationModel(instance);
  const Message = createMessageModel(instance);
  const Share = createSharedLinkModel(instance);
  const staging = playgroundStage(instance.connection);
  const rows = playgroundRows(Message);
  const history = playgroundHistory(Conversation, Message);
  const scope = { user: 'owner', conversationId: 'private-conversation' };
  let database: MongoMemoryServer | MongoMemoryReplSet;
  let time: Date;
  const writer = playgroundPublication(Conversation, () => time);

  beforeAll(async () => {
    database =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await instance.connect(database.getUri());
  });
  beforeEach(async () => {
    time = new Date();
    await Promise.all([Conversation.deleteMany({}), Message.deleteMany({}), Share.deleteMany({})]);
    await Conversation.create({ ...scope, endpoint: 'agents' });
  });
  afterAll(async () => {
    await instance.disconnect();
    await database?.stop();
  });

  it.each([false, true])(
    'recovers after a crash with published=%s and fences the previous owner',
    async (published) => {
      const first = await writer.claim(scope, null, 'revision');
      if (!first) throw new Error('Expected initial ownership');
      expect(await writer.claim(scope, null, 'other')).toBeNull();
      expect(await writer.takeover(scope, first.operation)).toBeNull();
      if (published) expect(await writer.publish(scope, first, null)).toBe(true);
      time = new Date(time.getTime() + LEASE_TTL_MS);
      expect(await writer.renew(scope, first)).toBe(false);
      const recovery = await writer.takeover(scope, first.operation);
      if (!recovery) throw new Error('Expected recovery ownership');
      expect(recovery.owner).not.toBe(first.owner);
      expect(await writer.release(scope, first, published)).toBe(false);
      expect(await writer.publish(scope, first, null)).toBe(false);
      expect(await writer.release(scope, recovery, !published)).toBe(false);
      expect(await writer.release(scope, recovery, published)).toBe(true);
      const stored = await Conversation.findOne(scope).lean();
      expect(stored?.messageHistoryRevision).toBe(published ? 'revision' : undefined);
      expect(await writer.claim(scope, published ? 'revision' : null, 'next')).toBeTruthy();
    },
  );

  it('repairs only the requested number of expired operations and retries interrupted repairs', async () => {
    const other = { ...scope, conversationId: 'other' };
    await Conversation.create({ ...other, endpoint: 'agents' });
    await writer.claim(scope, null, 'one');
    await writer.claim(other, null, 'two');
    time = new Date(time.getTime() + LEASE_TTL_MS);
    const repair = jest.fn(async () => {});
    expect(await writer.repair(0, repair)).toBe(0);
    expect(await writer.repair(1, repair)).toBe(1);
    expect(repair).toHaveBeenCalledTimes(1);
    await expect(
      writer.repair(1, async () => {
        throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    time = new Date(time.getTime() + LEASE_TTL_MS);
    expect(await writer.repair(1, repair)).toBe(1);
    expect(await writer.repair(1, repair)).toBe(0);
  });

  it('isolates pending text from direct reads, shares and ordinary message indexing', async () => {
    const turn = {
      action: 'insert',
      target: 'parent',
      requestId: 'request',
      base: null,
      messageId: 'manual',
      rowId: new instance.Types.ObjectId(),
      role: 'user',
      text: 'private-stage',
      tokenCount: 3,
    } as const;
    const operation = await staging.prepare(scope, turn);
    const ticket = await writer.claim(scope, null, operation);
    if (!ticket) throw new Error('Expected initial ownership');
    expect(await staging.retain(scope, operation, ticket.owner)).toBe(true);
    expect(await Message.findOne({ messageId: turn.messageId })).toBeNull();
    expect(await Message.countDocuments({ text: turn.text })).toBe(0);
    expect(await Share.countDocuments({ messages: turn.rowId })).toBe(0);
    expect(await Conversation.findOne(scope).lean()).not.toHaveProperty('playgroundPublication');
    expect(await staging.read({ ...scope, user: 'other' }, operation)).toBeNull();
    expect(
      await tenantStorage.run({ tenantId: 'other' }, () => staging.read(scope, operation)),
    ).toBeNull();
    time = new Date(time.getTime() + LEASE_TTL_MS);
    const replacement = await writer.takeover(scope, operation);
    if (!replacement) throw new Error('Expected replacement ownership');
    await staging.discard(scope, operation, replacement.owner);
    expect(await staging.read(scope, operation)).toMatchObject({ text: turn.text });
    await staging.discard(scope, operation, ticket.owner);
    expect(await staging.read(scope, operation)).toBeNull();
  });

  it('updates legacy role corrections without retaining the previous role identity', async () => {
    const row = await Message.create({
      ...scope,
      messageId: 'manual',
      playgroundOrigin: true,
      isCreatedByUser: false,
      sender: 'Trail Desk',
      model: 'agent_trail',
      iconURL: '/trail.png',
    });
    let sequence = 0;
    for (const [role, sender] of [
      ['assistant', 'Trail Desk'],
      ['user', 'User'],
      ['assistant', 'Assistant'],
    ] as const) {
      const operation = 'operation-' + ++sequence;
      const turn = {
        action: 'correct' as const,
        target: 'manual',
        messageId: 'manual',
        base: null,
        requestId: operation,
        rowId: row._id,
        role,
        text: 'edited',
        sender: 'Untrusted correction name',
        tokenCount: 1,
      };
      expect(await rows.reserve(scope, operation, turn, sequence, new Date())).toBe(true);
      expect(await rows.materialize(scope, operation, turn)).toBe(true);
      expect(await rows.materialize(scope, operation, turn)).toBe(true);
      const saved = await Message.findById(row._id).lean();
      if (sequence === 1)
        expect(saved).toMatchObject({ model: 'agent_trail', iconURL: '/trail.png' });
      expect(saved).toMatchObject({ sender, isCreatedByUser: role === 'user' });
      if (role === 'user') {
        expect(saved).not.toHaveProperty('model');
        expect(saved).not.toHaveProperty('iconURL');
      }
    }
  });

  it.each([undefined, { enabled: true }])(
    'finishes a published insertion at a leaf for a reader without ownership data (%j)',
    async (options) => {
      await Message.create({ ...scope, messageId: 'parent' });
      const turn = {
        action: 'insert',
        target: 'parent',
        requestId: 'request',
        base: null,
        messageId: 'manual',
        rowId: new instance.Types.ObjectId(),
        role: 'assistant',
        text: 'manual reply',
        endpoint: 'agents',
        model: 'agent_trail',
        sender: 'Trail Desk',
        iconURL: '/images/trail.png',
        tokenCount: 2,
      } as const;
      const operation = await staging.prepare(scope, turn);
      const ticket = await writer.claim(scope, null, operation);
      if (!ticket) throw new Error('Expected initial ownership');
      expect(await staging.retain(scope, operation, ticket.owner)).toBe(true);
      expect(
        await rows.reserve(
          scope,
          operation,
          turn,
          ticket.sequence,
          new Date(Date.now() + LEASE_TTL_MS),
        ),
      ).toBe(true);
      expect(await rows.pin(operation, turn)).toBe(true);
      expect(await rows.children(scope, operation)).toEqual([]);
      expect(await writer.publish(scope, ticket, null)).toBe(true);
      // The writer stopped here, before materialization.
      const seen = await history.read(
        scope,
        async () => (await Message.find(scope).lean()).map((row) => row.messageId).sort(),
        options,
      );
      expect(seen).toEqual(['manual', 'parent']);
    },
  );

  it('keeps the original edges until publication and never replays over a later edit', async () => {
    await Message.create({ ...scope, messageId: 'parent' });
    await Message.create({ ...scope, messageId: 'early', parentMessageId: 'parent' });
    const turn = {
      action: 'insert',
      target: 'parent',
      requestId: 'request',
      base: null,
      messageId: 'manual',
      rowId: new instance.Types.ObjectId(),
      role: 'assistant',
      text: 'manual reply',
      endpoint: 'agents',
      model: 'agent_trail',
      sender: 'Trail Desk',
      iconURL: '/images/trail.png',
      tokenCount: 2,
    } as const;
    const operation = await staging.prepare(scope, turn);
    const ticket = await writer.claim(scope, null, operation);
    if (!ticket) throw new Error('Expected initial ownership');
    expect(await staging.retain(scope, operation, ticket.owner)).toBe(true);
    expect(
      await rows.reserve(
        scope,
        operation,
        turn,
        ticket.sequence,
        new Date(Date.now() + LEASE_TTL_MS),
      ),
    ).toBe(true);
    expect(await rows.pin(operation, turn)).toBe(true);
    expect(await rows.children(scope, operation)).toEqual(['early']);
    expect(
      await Message.exists({ _id: turn.rowId, ...buildRetentionVisibilityFilter() }),
    ).toBeNull();
    expect(await Message.findOne({ ...scope, messageId: 'early' }).lean()).toMatchObject({
      parentMessageId: 'parent',
    });
    expect(await Message.exists({ ...scope, messageId: 'manual' })).toBeNull();
    await Message.create({ ...scope, messageId: 'late', parentMessageId: 'parent' });
    expect(await writer.publish(scope, ticket, null)).toBe(true);
    expect(await rows.materialize(scope, operation, turn)).toBe(true);
    expect(await Message.findOne({ ...scope, messageId: 'early' }).lean()).toMatchObject({
      parentMessageId: 'manual',
    });
    expect(await Message.findOne({ ...scope, messageId: 'late' }).lean()).toMatchObject({
      parentMessageId: 'parent',
    });
    const manual = await Message.findOne({ ...scope, messageId: 'manual' }).lean();
    expect(manual).toMatchObject({
      text: turn.text,
      endpoint: turn.endpoint,
      model: turn.model,
      sender: turn.sender,
      iconURL: turn.iconURL,
      isCreatedByUser: false,
      isUserSubmitted: true,
      tokenCount: 2,
    });
    await Message.updateOne({ _id: turn.rowId }, { $set: { text: 'corrected' } });
    expect(await rows.materialize(scope, operation, turn)).toBe(true);
    expect(await Message.findOne({ _id: turn.rowId }).lean()).toMatchObject({ text: 'corrected' });
    await Message.deleteOne({ _id: turn.rowId });
    expect(await rows.materialize(scope, operation, turn)).toBe(false);
    expect(await Message.exists({ _id: turn.rowId })).toBeNull();
  });

  it('checks a fresh conversation once and keeps the first direct message read', async () => {
    await Message.create({ ...scope, messageId: 'parent' });
    const check = jest.spyOn(Conversation, 'findOne');
    const load = jest.fn(() =>
      Message.findOne({ ...scope, messageId: 'parent' })
        .lean()
        .exec(),
    );
    try {
      expect(
        await history.readMessage({ user: scope.user, messageId: 'parent' }, load),
      ).toMatchObject({ messageId: 'parent' });
      expect(load).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
  });

  it('reuses the direct row after a settled revision with a single marker probe', async () => {
    await Message.create({ ...scope, messageId: 'parent' });
    await Conversation.updateOne(scope, { $set: { messageHistoryRevision: 'settled' } });
    const check = jest.spyOn(Conversation, 'findOne');
    const load = jest.fn(() =>
      Message.findOne({ ...scope, messageId: 'parent' })
        .lean()
        .exec(),
    );
    try {
      expect(
        await history.readMessage({ user: scope.user, messageId: 'parent' }, load),
      ).toMatchObject({ messageId: 'parent' });
      expect(load).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
  });

  it('revalidates a direct child read when a published insertion finishes during its first lookup', async () => {
    await Message.create({ ...scope, messageId: 'parent' });
    await Message.create({ ...scope, messageId: 'child', parentMessageId: 'parent' });
    const turn = {
      action: 'insert' as const,
      target: 'parent',
      requestId: 'direct',
      base: null,
      messageId: 'manual',
      rowId: new instance.Types.ObjectId(),
      role: 'user' as const,
      text: 'inserted',
      tokenCount: 1,
    };
    const operation = await staging.prepare(scope, turn);
    const ticket = await writer.claim(scope, null, operation);
    if (!ticket) throw new Error('Expected publication lease');
    await staging.retain(scope, operation, ticket.owner);
    await rows.reserve(
      scope,
      operation,
      turn,
      ticket.sequence,
      new Date(Date.now() + LEASE_TTL_MS),
    );
    await rows.pin(operation, turn);
    await writer.publish(scope, ticket, null);
    const identity = { user: scope.user, messageId: 'child' };
    const load = () => Message.findOne(identity).lean().exec();
    const first = await load();
    expect(first?.parentMessageId).toBe('parent');
    const pending = history.readMessage(
      identity,
      jest.fn(load).mockImplementationOnce(async () => {
        await rows.materialize(scope, operation, turn);
        await writer.release(scope, ticket, true);
        return first;
      }),
    );
    expect((await pending)?.parentMessageId).toBe('manual');
  });

  it('discovers a materialized direct row after a successor replaces its receipt', async () => {
    const identity = { user: scope.user, messageId: 'published' };
    const load = () => Message.findOne(identity).lean().exec();
    const started = jest.fn(load).mockImplementationOnce(async () => {
      await Message.create({ ...scope, messageId: 'published', playgroundSequence: 1 });
      await Conversation.updateOne(scope, {
        playgroundSequence: 2,
        messageHistoryRevision: 'next',
        playgroundReceipt: { messageId: 'successor', requestId: 'later' },
      });
      return null;
    });
    expect(await history.readMessage(identity, started)).toMatchObject({ messageId: 'published' });
  });

  it('counts message and ownership queries against the ordinary reader', async () => {
    await Message.create({ ...scope, messageId: 'parent' });
    const baseline = createMessageMethods(instance);
    const read = (enabled: boolean) =>
      createMessageMethods(instance, {
        readPlaygroundHistory: (target, load, options) =>
          history.read(target, load, { ...options, enabled }),
      });
    const message = jest.spyOn(Message, 'find');
    const conversation = jest.spyOn(Conversation, 'findOne');
    const owner = () =>
      Conversation.findOne(scope)
        .select('messageHistoryRevision +playgroundSequence +playgroundPublication')
        .lean()
        .exec();
    async function count(action: () => Promise<unknown>) {
      message.mockClear();
      conversation.mockClear();
      await action();
      return [message.mock.calls.length, conversation.mock.calls.length];
    }
    try {
      const dev = await count(() => baseline.getMessages(scope, CLIENT_MESSAGE_SELECT));
      const transcript = await count(() =>
        Promise.all([owner(), baseline.getMessages(scope, CLIENT_MESSAGE_SELECT)]),
      );
      expect(dev).toEqual([1, 0]);
      expect(transcript).toEqual([1, 1]);
      expect(await count(() => read(false).getMessages(scope, CLIENT_MESSAGE_SELECT))).toEqual(dev);
      expect(await count(() => read(true).getMessages(scope, CLIENT_MESSAGE_SELECT))).toEqual([
        1, 1,
      ]);
      for (const enabled of [false, true]) {
        expect(
          await count(() =>
            read(enabled).getMessages(scope, CLIENT_MESSAGE_SELECT, { ownership: owner() }),
          ),
        ).toEqual(transcript);
      }
      for (const enabled of [false, true]) {
        let release!: () => void;
        const ownership = new Promise<null>((resolve) => {
          release = () => resolve(null);
        });
        message.mockClear();
        const loading = read(enabled).getMessages(scope, CLIENT_MESSAGE_SELECT, { ownership });
        await Promise.resolve();
        const started = message.mock.calls.length;
        release();
        await loading;
        expect(started).toBe(enabled ? 0 : 1);
      }
      await Conversation.updateOne(scope, { $set: { playgroundSequence: 1 } });
      await Message.updateOne(scope, { $set: { playgroundSequence: 1 } });
      expect(
        await count(async () => {
          const rows = await read(true).getMessages(scope, CLIENT_MESSAGE_SELECT, {
            ownership: owner(),
          });
          expect(rows).toHaveLength(1);
          expect(rows[0]).not.toHaveProperty('playgroundSequence');
        }),
      ).toEqual([1, 2]);
    } finally {
      message.mockRestore();
      conversation.mockRestore();
    }
  });

  it.each([false, true])(
    'revalidates the full transcript across publication (concurrent ordinary parent=%s)',
    async (missing) => {
      await Message.insertMany([
        { ...scope, messageId: 'parent' },
        { ...scope, messageId: 'child', parentMessageId: 'parent' },
        { ...scope, messageId: 'manual', parentMessageId: 'parent', playgroundSequence: 1 },
      ]);
      const methods = createMessageMethods(instance, {
        readPlaygroundHistory: (target, load, options) =>
          history.read(
            target,
            async (witness) => {
              const value = await load(witness);
              if (witness?.parallel) {
                if (missing) {
                  await Message.create({ ...scope, messageId: 'new-parent' });
                  await Message.create({
                    ...scope,
                    messageId: 'new-manual',
                    parentMessageId: 'new-parent',
                    playgroundSequence: 1,
                  });
                }
                await Message.updateOne(
                  { ...scope, messageId: 'child' },
                  {
                    $set: { parentMessageId: 'manual', playgroundSequence: 1 },
                  },
                );
              }
              return value;
            },
            { ...options, enabled: false },
          ),
      });
      const query = jest.spyOn(Message, 'find');
      try {
        const pending = methods.getMessages(scope, CLIENT_MESSAGE_SELECT, {
          ownership: Promise.resolve({ playgroundSequence: 1 }),
        });
        const result = await pending;
        const expected = [
          'child',
          'manual',
          'parent',
          ...(missing ? ['new-parent', 'new-manual'] : []),
        ];
        expect(result.map((row) => row.messageId).sort()).toEqual(expected.sort());
        expect(result.find((row) => row.messageId === 'child')?.parentMessageId).toBe('manual');
        expect(query).toHaveBeenCalledTimes(2);
        expect(query).toHaveBeenNthCalledWith(2, scope);
      } finally {
        query.mockRestore();
      }
    },
  );

  it('returns one coherent revision across publication and deduplicates an insertion retry', async () => {
    await Message.create({ ...scope, messageId: 'parent' });
    await Message.create({ ...scope, messageId: 'child', parentMessageId: 'parent' });
    const turn = {
      action: 'insert',
      target: 'parent',
      requestId: 'request',
      base: null,
      messageId: 'manual',
      rowId: new instance.Types.ObjectId(),
      role: 'assistant',
      text: 'manual text',
      tokenCount: 2,
    } as const;
    const guard = jest.fn(async () => {});
    await expect(
      history.write(scope, turn, async () => {
        throw new Error('ineligible');
      }),
    ).rejects.toThrow('ineligible');
    expect(await Message.exists({ _id: turn.rowId })).toBeNull();
    expect(await Message.exists({ ...scope, playgroundEdge: { $exists: true } })).toBeNull();
    let reads = 0;
    const result = await history.read(
      scope,
      async (witness) => {
        if (++reads !== 1) return Message.find(scope).lean();
        const first = await Message.find(scope).lean();
        expect(await history.write(scope, turn, guard)).toEqual({ messageId: 'manual' });
        // A later cursor batch sees the insertion after the old child was already read.
        const last = await Message.findOne({ ...scope, messageId: 'manual' })
          .select('+playgroundSequence')
          .lean()
          .orFail();
        if (witness) witness.sequence = last.playgroundSequence ?? 0;
        return [...first, last];
      },
      { enabled: true, ownership: Promise.resolve({}) },
    );
    const edges = (values: typeof result) =>
      values.map(({ messageId, parentMessageId }) => [messageId, parentMessageId ?? null]).sort();
    const previous = [
      ['child', 'parent'],
      ['parent', null],
    ];
    const published = [
      ['child', 'manual'],
      ['manual', 'parent'],
      ['parent', null],
    ];
    expect([previous, published]).toContainEqual(edges(result));
    const next = await history.read(scope, () => Message.find(scope).lean().exec());
    expect(edges(next)).toEqual(published);
    const methods = createMessageMethods(instance, {
      readPlaygroundHistory: (target, load, options) =>
        history.read(target, load, { ...options, enabled: true }),
    });
    const check = jest.spyOn(Conversation, 'findOne');
    try {
      // Only a rewritten child is returned. Its sequence still fences the older projection.
      const child = await methods.getMessages(
        { ...scope, messageId: 'child' },
        CLIENT_MESSAGE_SELECT,
        {
          ownership: Promise.resolve({}),
        },
      );
      expect(child).toMatchObject([{ messageId: 'child', parentMessageId: 'manual' }]);
      expect(check).toHaveBeenCalled();
    } finally {
      check.mockRestore();
    }
    expect(guard).toHaveBeenCalledWith(['child']);
    expect(
      await history.write(
        scope,
        { ...turn, rowId: new instance.Types.ObjectId(), messageId: 'new-id' },
        guard,
      ),
    ).toEqual({ messageId: 'manual' });
    expect(await history.write(scope, { ...turn, text: 'different' }, guard)).toEqual({
      code: 'playground_stale',
    });
    for (const change of [
      { target: 'other' },
      { role: 'user' as const },
      { endpoint: 'agents' },
      { model: 'other' },
      { sender: 'Other' },
      { iconURL: '/other.png' },
    ]) {
      expect(await history.write(scope, { ...turn, ...change }, guard)).toEqual({
        code: 'playground_stale',
      });
    }
    await Message.updateOne(
      { ...scope, messageId: 'manual' },
      { $set: { text: 'Edited after publication' } },
    );
    expect(await history.write(scope, turn, guard)).toEqual({ messageId: 'manual' });
    await Conversation.updateOne(scope, { $unset: { 'playgroundReceipt.digest': 1 } });
    await Message.updateOne({ ...scope, messageId: 'manual' }, { $set: { text: turn.text } });
    expect(await history.write(scope, turn, guard)).toEqual({ messageId: 'manual' });
    expect(await history.write(scope, { ...turn, model: 'other' }, guard)).toEqual({
      code: 'playground_stale',
    });
    expect(await Message.countDocuments(scope)).toBe(3);
  });

  it.each(['reserved', 'removed', 'collision'])(
    'reads after a crash with a %s row',
    async (outcome) => {
      await Message.create({ ...scope, messageId: 'parent' });
      await Message.create({ ...scope, messageId: 'child', parentMessageId: 'parent' });
      const turn = {
        action: 'insert',
        target: 'parent',
        requestId: 'request',
        base: null,
        messageId: 'manual',
        rowId: new instance.Types.ObjectId(),
        role: 'assistant',
        text: 'manual text',
        tokenCount: 2,
      } as const;
      const operation = await staging.prepare(scope, turn);
      const ticket = await writer.claim(scope, null, operation);
      if (!ticket) throw new Error('Expected initial ownership');
      await staging.retain(scope, operation, ticket.owner);
      await rows.reserve(
        scope,
        operation,
        turn,
        ticket.sequence,
        new Date(Date.now() + LEASE_TTL_MS),
      );
      await rows.pin(operation, turn);
      expect(
        await writer.publish(scope, ticket, null, {
          requestId: turn.requestId,
          messageId: turn.messageId,
          action: turn.action,
          target: turn.target,
          base: turn.base,
        }),
      ).toBe(true);
      if (outcome === 'removed') await Message.deleteOne({ _id: turn.rowId });
      if (outcome === 'collision')
        await Message.create({ ...scope, messageId: turn.messageId, text: 'ordinary send' });
      if (outcome === 'reserved') {
        const identity = { user: scope.user, messageId: turn.messageId };
        const direct = await history.readMessage(identity, () =>
          Message.findOne(identity).lean().exec(),
        );
        expect(direct?.text).toBe(turn.text);
      }
      const values = await history.read(scope, () => Message.find(scope).lean().exec());
      if (outcome !== 'reserved') {
        expect(values.find((row) => row.messageId === 'child')?.parentMessageId).toBe('parent');
        expect(values.some((row) => row.text === turn.text)).toBe(false);
        if (outcome === 'collision')
          expect(values.find((row) => row.messageId === turn.messageId)?.text).toBe(
            'ordinary send',
          );
        return;
      }
      expect(values.find((row) => row.messageId === 'child')?.parentMessageId).toBe('manual');
      expect(values.find((row) => row.messageId === 'manual')?.text).toBe('manual text');
      expect(await Conversation.findOne(scope).lean()).toMatchObject({ messages: [turn.rowId] });
    },
  );

  it.each(['read', 'repair'] as const)(
    'stores the Insights agent of an insert that a later %s finishes',
    async (finisher) => {
      await Conversation.collection.updateOne(scope, { $set: { initial_agent_id: 'agent-a' } });
      await Message.create({ ...scope, messageId: 'parent' });
      const turn = {
        action: 'insert',
        target: 'parent',
        requestId: 'request',
        base: null,
        messageId: 'manual',
        rowId: new instance.Types.ObjectId(),
        role: 'user',
        text: 'manual text',
        tokenCount: 2,
      } as const;
      const operation = await staging.prepare(scope, turn);
      const ticket = await writer.claim(scope, null, operation);
      if (!ticket) throw new Error('Expected initial ownership');
      await staging.retain(scope, operation, ticket.owner);
      await rows.reserve(
        scope,
        operation,
        turn,
        ticket.sequence,
        new Date(Date.now() + LEASE_TTL_MS),
      );
      await rows.pin(operation, turn);
      expect(await writer.publish(scope, ticket, null)).toBe(true);
      if (finisher === 'read') {
        await history.read(scope, () => Message.find(scope).lean().exec());
      } else {
        await Conversation.updateOne(scope, {
          $set: { 'playgroundPublication.until': new Date(0) },
        });
        expect(await history.repair(1)).toBe(1);
      }
      const stored = await Message.collection.findOne({ messageId: turn.messageId });
      expect(stored?.insightsAgentId).toBe('agent-a');
    },
  );

  it.each([false, true])(
    'repairs a crash between making an inserted turn visible and moving its children (enabled=%s)',
    async (enabled) => {
      await Message.create({ ...scope, messageId: 'parent' });
      await Message.create({ ...scope, messageId: 'child', parentMessageId: 'parent' });
      const turn = {
        action: 'insert',
        target: 'parent',
        requestId: 'interrupted',
        base: null,
        messageId: 'manual',
        rowId: new instance.Types.ObjectId(),
        role: 'assistant',
        text: 'manual text',
        tokenCount: 2,
      } as const;
      const original = Message.updateMany.bind(Message);
      const move = jest.spyOn(Message, 'updateMany');
      move.mockImplementation((...args: Parameters<typeof original>) => {
        if (!Array.isArray(args[1]) && args[1]?.$set?.parentMessageId === turn.messageId) {
          throw new Error('interrupted edge materialization');
        }
        return original(...args);
      });
      try {
        await expect(history.write(scope, turn, async () => {})).rejects.toThrow(
          'interrupted edge materialization',
        );
      } finally {
        move.mockRestore();
      }
      const load = () => Message.find(scope).lean().exec();
      const partial = await load();
      expect(partial.map((row) => row.messageId)).toContain('manual');
      expect(partial.find((row) => row.messageId === 'child')?.parentMessageId).toBe('parent');
      const methods = createMessageMethods(instance, {
        readPlaygroundHistory: (target, read, options) =>
          history.read(target, read, { ...options, enabled }),
      });
      const result = await methods.getMessages(scope, CLIENT_MESSAGE_SELECT);
      for (const row of result) {
        for (const field of ['playgroundEdge', 'playgroundTurn', 'playgroundSequence']) {
          expect(row).not.toHaveProperty(field);
        }
      }
      expect(result.find((row) => row.messageId === 'child')?.parentMessageId).toBe('manual');
      expect(result.find((row) => row.messageId === 'manual')?.parentMessageId).toBe('parent');
    },
  );

  it('refuses a new share during preparation and invalidates a refresh prepared on the old revision', async () => {
    const target = await Message.create({ ...scope, messageId: 'parent', text: 'first' });
    const child = await Message.create({
      ...scope,
      messageId: 'child',
      parentMessageId: 'parent',
      text: 'second',
    });
    const link = await Share.create({
      ...scope,
      shareId: 'existing',
      messages: [target._id, child._id],
      targetMessageId: 'child',
    });
    const shares = createShareMethods(instance);
    const turn = {
      action: 'insert',
      target: 'parent',
      requestId: 'request',
      base: null,
      messageId: 'manual',
      rowId: new instance.Types.ObjectId(),
      role: 'user',
      text: 'private text',
      tokenCount: 2,
    } as const;
    await history.write(scope, turn, async () => {
      await expect(
        shares.createSharedLink(scope.user, scope.conversationId, 'another'),
      ).rejects.toMatchObject({ code: 'SHARE_REVISION_MISMATCH' });
      await expect(shares.updateSharedLink(scope.user, 'existing')).rejects.toMatchObject({
        code: 'SHARE_REVISION_MISMATCH',
      });
      expect(
        (
          await Share.updateOne(
            { _id: link._id, __v: link.__v },
            { $set: { messages: [turn.rowId] } },
          )
        ).matchedCount,
      ).toBe(0);
    });
    expect((await Share.findById(link._id).lean())?.messages).toEqual([target._id, child._id]);
    const publicView = await shares.getSharedMessages('existing', undefined, {
      snapshotFiles: false,
    });
    expect(JSON.stringify(publicView)).not.toMatch(/playground(?:Edge|Turn|Sequence)/);
    for (const field of ['playgroundEdge', 'playgroundTurn', 'playgroundSequence']) {
      expect(Message.schema.path(field).options.meiliIndex).not.toBe(true);
    }
    expect(publicView?.messages.map((row) => row.text)).toEqual(['first', 'second']);
    expect(publicView?.messages[1].parentMessageId).toBe(publicView?.messages[0].messageId);
  });

  it('rejects a share prepared before a private insertion publishes', async () => {
    await Message.create({ ...scope, messageId: 'parent' });
    const shares = createShareMethods(instance);
    await expect(
      shares.createSharedLink(
        scope.user,
        scope.conversationId,
        'parent',
        undefined,
        false,
        async () => {
          const first = await writer.claim(scope, null, 'edit');
          if (!first) throw new Error('Expected ownership');
          await writer.publish(scope, first, null);
          await writer.release(scope, first, true);
        },
      ),
    ).rejects.toMatchObject({ code: 'SHARE_REVISION_MISMATCH' });
    expect(await Share.countDocuments(scope)).toBe(0);
  });

  it.each([false, true])(
    'erases private records after conversation deletion with materialized=%s',
    async (materialized) => {
      const turn = {
        action: 'insert',
        target: 'parent',
        requestId: 'retry',
        base: null,
        role: 'user',
        text: 'private',
        messageId: 'manual',
        rowId: new instance.Types.ObjectId(),
        tokenCount: 1,
      } as const;
      const operation = await staging.prepare(scope, turn);
      const ticket = await writer.claim(scope, null, operation);
      if (!ticket) throw new Error('Expected ownership');
      await staging.retain(scope, operation, ticket.owner);
      await rows.reserve(
        scope,
        operation,
        turn,
        ticket.sequence,
        new Date(Date.now() + LEASE_TTL_MS),
      );
      await rows.pin(operation, turn);
      if (materialized) {
        expect(await writer.publish(scope, ticket, null)).toBe(true);
        await rows.materialize(scope, operation, turn);
      }
      await Conversation.deleteOne(scope);
      await instance.connection
        .collection<{ _id: string; checkAt: Date }>('playgroundStaging')
        .updateOne({ _id: operation }, { $set: { checkAt: new Date(0) } });
      await history.repair(1);
      expect(await staging.read(scope, operation)).toBeNull();
      expect(await Message.exists({ _id: turn.rowId })).toBeNull();
    },
  );

  it('publishes the revision once and keeps the owner token private', async () => {
    const first = await writer.claim(scope, null, 'revision');
    if (!first) throw new Error('Expected initial ownership');
    expect(await Conversation.findOne(scope).lean()).not.toHaveProperty('playgroundPublication');
    expect(await writer.publish({ ...scope, user: 'another' }, first, null)).toBe(false);
    expect(await writer.publish(scope, first, 'stale')).toBe(false);
    expect(await writer.publish(scope, first, null)).toBe(true);
    expect(await writer.publish(scope, first, null)).toBe(false);
    expect(await Conversation.findOne(scope).select('+agentEventActorEpoch').lean()).toMatchObject({
      messageHistoryRevision: 'revision',
      agentEventActorEpoch: 1,
    });
  });
});
