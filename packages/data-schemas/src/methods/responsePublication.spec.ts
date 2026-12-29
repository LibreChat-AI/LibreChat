import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { RetentionMode } from 'librechat-data-provider';
import type { ClientSession } from 'mongoose';
import type { ResponseStorage, ResponseTerminalReceipt } from './response';
import type { StoredResponseRecord } from '~/models/response';
import type { ResponseTurnWrites } from './responseTurn';
import type { ResponseTicket } from './responseTicket';
import type { DatabaseWrite } from './test-helpers';
import {
  closeResponseScopes,
  eraseResponseRecords,
  createResponseRetention,
} from './responseScope';
import { interceptWrites, snapshotCollections, topologies } from './test-helpers';
import { createFixedScheduleHold, FixedScheduleConflict } from './fixedSchedule';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { createChatPublicationMethods } from './chatPublication';
import { createStoredResponseModel } from '~/models/response';
import { createConversationMethods } from './conversation';
import { deletionJournal } from './deletionJournal';
import { createResponseStorage } from './response';
import { durableWrite } from '~/utils/durability';
import { createMessageMethods } from './message';
import { createUserMethods } from './user';
import { createModels } from '~/models';

jest.setTimeout(120_000);

const DAY = 24 * 60 * 60 * 1000;
const owner = { userId: new mongoose.Types.ObjectId().toHexString(), tenantId: 'tenant-a' };
const inputId = 'input-one';
const replyId = 'resp_one';
const turnJSON = '{"version":1}';
const receipt: ResponseTerminalReceipt = {
  generationCreatedAt: 10,
  providerExecutionId: 'provider-one',
  status: 'completed',
  responseJSON: '{"final":"answer"}',
  turnJSON,
};
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId: owner.tenantId }, work);
const chats = () => mongoose.connection.collection('conversations');
const messages = () => mongoose.connection.collection('messages');
const responses = () => createStoredResponseModel(mongoose).collection;
const tickets = () => mongoose.connection.collection<ResponseTicket>('chatpublicationrepairs');

let conversationId: string;
let storage: ResponseStorage;
let publications: ReturnType<typeof createChatPublicationMethods>;

type Shape = 'new chat' | 'stored chat' | 'resumed pause';
const shapes: Shape[] = ['new chat', 'stored chat', 'resumed pause'];

function turn(shape: Shape): ResponseTurnWrites {
  const input = {
    messageId: inputId,
    conversationId,
    parentMessageId: 'root',
    isCreatedByUser: true,
    isUserSubmitted: true,
    text: 'question',
    sender: 'User',
  };
  const reply = {
    messageId: replyId,
    conversationId,
    parentMessageId: inputId,
    isCreatedByUser: false,
    unfinished: false,
    text: 'final answer',
    sender: 'Agent',
  };
  return {
    intentJSON: turnJSON,
    context: { userId: owner.userId },
    conversation: { conversationId, endpoint: 'agents', agent_id: 'agent-one' },
    initialAgentId: 'agent-one',
    messages: shape === 'resumed pause' ? [reply] : [input, reply],
  };
}

/** The response row as a worker leaves it, and the chat as it was before the finish. */
async function seed(shape: Shape): Promise<StoredResponseRecord> {
  if (shape !== 'new chat') {
    const { saveMessage, getMessages, deleteMessages } = createMessageMethods(mongoose);
    const { saveConvo } = createConversationMethods(mongoose, { getMessages, deleteMessages });
    const context = { userId: owner.userId };
    const saved = [];
    if (shape === 'resumed pause') {
      const { messages: rows } = turn('stored chat');
      saved.push(await saveMessage(context, rows[0]));
      saved.push(await saveMessage(context, { ...rows[1], text: 'partial', unfinished: true }));
    } else {
      saved.push(
        await saveMessage(context, {
          messageId: 'earlier',
          conversationId,
          parentMessageId: 'root',
          text: 'earlier',
        }),
      );
    }
    await saveConvo(
      context,
      { conversationId, endpoint: 'agents' },
      { appendMessageIds: saved.flatMap((row) => (row?._id ? [String(row._id)] : [])) },
    );
  }
  const row = await createStoredResponseModel(mongoose).create({
    ...owner,
    responseId: replyId,
    requestKey: 'request-one',
    fingerprint: 'fingerprint',
    agentId: 'agent-one',
    requestJSON: '{}',
    conversationId,
    parentMessageId: 'root',
    status: 'materializing',
    generationCreatedAt: receipt.generationCreatedAt,
    responseJSON: '{}',
    pendingTerminal: receipt,
    revision: 3,
  });
  return row.toObject();
}

const finish = (shape: Shape, using = storage) =>
  using.finishTerminal(owner, replyId, 3, receipt, turn(shape));
const repair = async () => {
  await tickets().updateMany({}, { $set: { recheckAt: new Date(0) } });
  await runAsSystem(() => publications.repairChatPublications(10));
};

/** Exactly one finished turn, listed once, and nothing that only helps to write it. */
async function expectPublished(shape: Shape): Promise<void> {
  const stored = await responses().findOne({ responseId: replyId });
  expect(stored).toMatchObject({ status: 'completed', responseJSON: receipt.responseJSON });
  expect(stored).not.toHaveProperty('pendingTerminal');
  const rows = await messages().find({}).sort({ messageId: 1 }).toArray();
  expect(rows.map((row) => row.messageId)).toEqual(
    shape === 'stored chat' ? ['earlier', inputId, replyId] : [inputId, replyId],
  );
  for (const row of rows) {
    expect(row).toMatchObject({ user: owner.userId, tenantId: owner.tenantId, conversationId });
    expect(row).not.toHaveProperty('expiredAt');
  }
  expect(rows.find((row) => row.messageId === replyId)).toMatchObject({
    text: 'final answer',
    unfinished: false,
  });
  const parents = await chats().find({}).toArray();
  expect(parents).toHaveLength(1);
  expect(parents[0]).toMatchObject({ conversationId, user: owner.userId });
  expect(parents[0]).not.toHaveProperty('expiredAt');
  expect(parents[0].messages.map(String).sort()).toEqual(rows.map((row) => String(row._id)).sort());
  expect(await tickets().countDocuments({})).toBe(0);
}

async function expectErased(): Promise<void> {
  expect(await messages().countDocuments({ messageId: { $in: [inputId, replyId] } })).toBe(0);
  expect(await messages().countDocuments({ user: { $exists: false } })).toBe(0);
  expect(await chats().countDocuments({ user: { $exists: false } })).toBe(0);
  expect(await tickets().countDocuments({})).toBe(0);
}

/** As the deletion of one chat does after it has erased the responses. */
async function eraseChat(): Promise<void> {
  await chats().deleteMany({ conversationId });
  await messages().deleteMany({ conversationId });
}

/** The server stops right after its write number `last`: no later write happens, cleanup included. */
async function stopAfter(last: number, work: () => Promise<unknown>): Promise<boolean> {
  let count = 0;
  let stopped = false;
  const restore = interceptWrites(mongoose, {
    before: () => {
      if (stopped) throw new Error('Server stopped');
    },
    after: () => {
      count += 1;
      if (count < last) return;
      stopped = true;
      throw new Error('Server stopped');
    },
  });
  try {
    await work().catch(() => undefined);
  } finally {
    restore();
  }
  return stopped;
}

/** Runs `event` once, just before the first write that matches. */
function once(match: (write: DatabaseWrite) => boolean, event: () => Promise<unknown>) {
  let pending = true;
  const restore = interceptWrites(mongoose, {
    before: async (write) => {
      if (!pending || !match(write)) return;
      pending = false;
      await event();
    },
  });
  return { restore, ran: () => !pending };
}

/** How a server without this module finishes a response: everything in one transaction. */
async function finishInTransaction(shape: Shape): Promise<boolean> {
  const { context, conversation, initialAgentId, messages: rows } = turn(shape);
  return mongoose.connection.transaction(async (saveSession: ClientSession) => {
    const current = await createStoredResponseModel(mongoose).findOneAndUpdate(
      { responseId: replyId, revision: 3, status: 'materializing' },
      {
        $set: { status: receipt.status, responseJSON: receipt.responseJSON },
        $unset: { pendingTerminal: 1 },
        $inc: { revision: 1 },
      },
      { session: saveSession },
    );
    if (!current) return false;
    const { claim: claimFixedScheduleWrite } = createFixedScheduleHold(mongoose);
    const { saveMessage, getMessages, deleteMessages } = createMessageMethods(mongoose, {
      saveSession,
      claimFixedScheduleWrite,
    });
    const { saveConvo } = createConversationMethods(mongoose, {
      saveSession,
      claimFixedScheduleWrite,
      getMessages,
      deleteMessages,
    });
    const appendMessageIds: string[] = [];
    for (const message of rows) {
      const saved = await saveMessage(context, message);
      if (!saved) throw new Error('Response message materialization failed');
      appendMessageIds.push(String(saved._id));
    }
    const saved = await saveConvo(context, conversation, { initialAgentId, appendMessageIds });
    if (!saved || !('conversationId' in saved)) throw new Error('Conversation was not saved');
    return true;
  });
}

const isFill = ({ name, collection, args }: DatabaseWrite) =>
  name === 'findOneAndUpdate' &&
  collection === 'messages' &&
  JSON.stringify(args[1]).includes(replyId);
const isFinal = ({ name, collection, args }: DatabaseWrite) =>
  name === 'findOneAndUpdate' &&
  collection === responses().collectionName &&
  JSON.stringify(args[1]).includes('responseJSON');
const isCommit = ({ name, collection, args }: DatabaseWrite) =>
  name === 'findOneAndUpdate' &&
  collection === 'conversations' &&
  JSON.stringify(args[1]).includes('$addToSet');

const modelCollections = ['Message', 'Conversation', 'StoredResponse', 'ResponseScope'] as const;
const rawCollections = ['chatpublicationrepairs', 'messageDeletionJournal'] as const;

const capture = async () => {
  const restore = await snapshotCollections(mongoose, modelCollections);
  return async () => {
    await Promise.all([
      restore(),
      ...rawCollections.map((name) => mongoose.connection.collection(name).deleteMany({})),
    ]);
  };
};

describe.each(['standalone', 'replica set'] as const)('on a %s', (topology) => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies[topology]();
    stop = server.stop;
    await mongoose.connect(server.uri, { autoIndex: false });
    createModels(mongoose);
    await Promise.all([
      mongoose.models.Message.createIndexes(),
      mongoose.models.Conversation.createIndexes(),
      createStoredResponseModel(mongoose).createIndexes(),
    ]);
    const { claim } = createFixedScheduleHold(mongoose);
    storage = createResponseStorage(mongoose, { claimFixedScheduleWrite: claim });
    publications = createChatPublicationMethods(mongoose);
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });
  beforeEach(async () => {
    conversationId = randomUUID();
    await Promise.all([
      ...modelCollections.map((name) => mongoose.models[name].collection.deleteMany({})),
      ...rawCollections.map((name) => mongoose.connection.collection(name).deleteMany({})),
    ]);
  });

  it('really is the topology the suite names', async () => {
    const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
    expect(Boolean(hello?.setName)).toBe(topology === 'replica set');
  });

  describe.each(shapes)('%s', (shape) => {
    it('publishes the turn once', () =>
      scoped(async () => {
        await seed(shape);
        expect(await finish(shape)).toMatchObject({ ok: true, record: { status: 'completed' } });
        await expectPublished(shape);
        expect(await finish(shape)).toEqual({ ok: false, code: 'response_conflict' });
        await expectPublished(shape);
      }));

    it('publishes once under parallel finishers', () =>
      scoped(async () => {
        await seed(shape);
        const restore = await capture();
        for (let round = 0; round < 5; round++) {
          if (round > 0) await restore();
          const results = await Promise.all(Array.from({ length: 6 }, () => finish(shape)));
          expect(results.filter((result) => result.ok)).toHaveLength(1);
          await repair();
          await expectPublished(shape);
        }
      }));

    it('completes after a stop behind any single write', () =>
      scoped(async () => {
        await seed(shape);
        const restore = await capture();
        let last = 1;
        for (; ; last++) {
          if (last > 1) await restore();
          const stopped = await stopAfter(last, () => finish(shape));
          const before = await responses().findOne({ responseId: replyId });
          const retried = await finish(shape);
          expect(retried.ok).toBe(before?.status === 'materializing');
          await repair();
          await expectPublished(shape);
          if (!stopped) break;
        }
        expect(last).toBeGreaterThan(5);
      }));

    it.each(['owner', 'conversation'] as const)(
      'leaves nothing behind when the %s is erased after a stop behind any single write',
      (scope) =>
        scoped(async () => {
          const ids = scope === 'conversation' ? [conversationId] : undefined;
          await seed(shape);
          const restore = await capture();
          for (let last = 1; ; last++) {
            if (last > 1) await restore();
            const stopped = await stopAfter(last, () => finish(shape));
            await closeResponseScopes(mongoose, owner, ids);
            await eraseResponseRecords(mongoose, owner, ids);
            if (ids) await eraseChat();
            await expectErased();
            expect(await finish(shape)).toEqual({ ok: false, code: 'response_conflict' });
            await expectErased();
            if (!stopped) break;
          }
        }),
    );

    it.each(['owner', 'conversation'] as const)(
      'brings nothing back when the %s is erased before any single write',
      (scope) =>
        scoped(async () => {
          const ids = scope === 'conversation' ? [conversationId] : undefined;
          await seed(shape);
          const restore = await capture();
          for (let index = 1; ; index++) {
            if (index > 1) await restore();
            let count = 0;
            let erasing = false;
            let erased = false;
            const restoreWrites = interceptWrites(mongoose, {
              before: async () => {
                if (erasing || ++count !== index) return;
                erasing = true;
                await closeResponseScopes(mongoose, owner, ids);
                await eraseResponseRecords(mongoose, owner, ids);
                if (ids) await eraseChat();
                erasing = false;
                erased = true;
              },
            });
            try {
              await finish(shape).catch(() => undefined);
            } finally {
              restoreWrites();
            }
            if (!erased) break;
            await repair();
            await expectErased();
            expect(await chats().countDocuments({ conversationId })).toBe(0);
          }
        }),
    );

    it('rolls an abandoned turn back once its scope is closed, without its eraser', () =>
      scoped(async () => {
        await seed(shape);
        const commit = once(isCommit, async () => {
          throw new Error('Server stopped');
        });
        await finish(shape).catch(() => undefined);
        commit.restore();
        expect(commit.ran()).toBe(true);
        await closeResponseScopes(mongoose, owner);
        expect(await finish(shape)).toEqual({ ok: false, code: 'response_conflict' });
        await repair();
        expect(await messages().countDocuments({ messageId: inputId })).toBe(
          shape === 'resumed pause' ? 1 : 0,
        );
        expect(await tickets().countDocuments({})).toBe(0);
        expect(await messages().countDocuments({ user: { $exists: false } })).toBe(0);
        expect(await chats().countDocuments({ user: { $exists: false } })).toBe(0);
      }));
  });

  it('withdraws a finisher that opens its ticket after another one has finished', () =>
    scoped(async () => {
      await seed('new chat');
      const late = once(
        ({ name, collection }) => name === 'insertOne' && collection === 'chatpublicationrepairs',
        async () => {
          await finish('new chat');
          await chats().updateOne({}, { $set: { agent_id: 'chosen since' } });
        },
      );
      const result = await finish('new chat');
      late.restore();
      expect(late.ran()).toBe(true);
      expect(result).toEqual({ ok: false, code: 'response_conflict' });
      expect(await chats().findOne({})).toMatchObject({ agent_id: 'chosen since' });
      await expectPublished('new chat');
      expect(await messages().countDocuments({})).toBe(2);
    }));

  it('continues with a message that another server stored under an id of its own', () =>
    scoped(async () => {
      await seed('new chat');
      const { saveMessage } = createMessageMethods(mongoose);
      const fill = once(isFill, async () => {
        for (const message of turn('new chat').messages)
          await saveMessage({ userId: owner.userId }, message);
      });
      expect((await finish('new chat')).ok).toBe(true);
      fill.restore();
      expect(fill.ran()).toBe(true);
      await expectPublished('new chat');
    }));

  it('continues in a chat that another writer created meanwhile', () =>
    scoped(async () => {
      await seed('new chat');
      const commit = once(isCommit, () =>
        chats().insertOne({
          conversationId,
          user: owner.userId,
          tenantId: owner.tenantId,
          title: 'Created meanwhile',
          messages: [],
        }),
      );
      expect((await finish('new chat')).ok).toBe(true);
      commit.restore();
      expect(commit.ran()).toBe(true);
      expect(await chats().findOne({})).toMatchObject({ title: 'Created meanwhile' });
      await expectPublished('new chat');
    }));

  it('keeps written rows while the list of the chat is being rebuilt', () =>
    scoped(async () => {
      await seed('stored chat');
      // The response is final, the ticket is still open, and the chat lists nothing.
      const close = once(
        ({ name, collection }) => name === 'deleteOne' && collection === 'chatpublicationrepairs',
        async () => {
          throw new Error('Server stopped');
        },
      );
      expect((await finish('stored chat')).ok).toBe(true);
      close.restore();
      expect(await tickets().countDocuments({})).toBe(1);
      const list = (await chats().findOne({}))?.messages;
      await chats().updateOne({}, { $set: { messages: [] } });
      await repair();
      await chats().updateOne({}, { $set: { messages: list } });
      await expectPublished('stored chat');
    }));

  it('makes a history rebuild notice the new messages', () =>
    scoped(async () => {
      await seed('stored chat');
      await chats().updateOne({}, { $set: { chatMembershipRevision: 4 } });
      expect((await finish('stored chat')).ok).toBe(true);
      expect((await chats().findOne({}))?.chatMembershipRevision).toBe(5);
    }));

  describe('after more than a day without a server', () => {
    const abandon = async () => {
      await seed('new chat');
      const fill = once(isFill, async () => {
        throw new Error('Server stopped');
      });
      await finish('new chat').catch(() => undefined);
      fill.restore();
      expect(fill.ran()).toBe(true);
      await messages().deleteMany({ user: { $exists: false } });
      await chats().deleteMany({ user: { $exists: false } });
      await tickets().updateMany({}, { $set: { stagedAt: new Date(Date.now() - DAY - 1000) } });
    };

    it('writes the turn although its placeholders have expired', () =>
      scoped(async () => {
        await abandon();
        expect(await messages().countDocuments({})).toBe(1);
        expect((await finish('new chat')).ok).toBe(true);
        await expectPublished('new chat');
      }));

    it('does not bring back a message the person deleted', () =>
      scoped(async () => {
        await abandon();
        const row = await messages().findOne({ messageId: inputId });
        if (!row) throw new Error('Missing input fixture');
        await deletionJournal(mongoose, { user: owner.userId, conversationId }).mark(
          inputId,
          'root',
          new mongoose.Types.ObjectId(String(row._id)),
        );
        await messages().deleteOne({ messageId: inputId });
        expect((await finish('new chat')).ok).toBe(true);
        const rows = await messages().find({}).toArray();
        expect(rows.map((message) => message.messageId)).toEqual([replyId]);
        expect((await chats().findOne({}))?.messages.map(String)).toEqual([String(rows[0]._id)]);
        expect(await tickets().countDocuments({})).toBe(0);
      }));
  });

  it('stops when a failover lost its recovery record, and completes on the next attempt', () =>
    scoped(async () => {
      await seed('new chat');
      const fill = once(
        ({ name, collection }) => name === 'findOneAndUpdate' && collection === 'messages',
        async () => {
          await tickets().deleteMany({});
          await messages().deleteMany({});
        },
      );
      expect(await finish('new chat')).toEqual({ ok: false, code: 'response_conflict' });
      fill.restore();
      expect(fill.ran()).toBe(true);
      expect(await messages().countDocuments({})).toBe(0);
      expect(await chats().countDocuments({})).toBe(0);
      expect((await finish('new chat')).ok).toBe(true);
      await expectPublished('new chat');
    }));

  it('asks for a durable write wherever a later step relies on it', () =>
    scoped(async () => {
      await seed('new chat');
      const seen = new Set<string>();
      const restore = interceptWrites(mongoose, {
        before: ({ name, collection, args }) => {
          if (
            JSON.stringify(args).includes(
              `"writeConcern":${JSON.stringify(durableWrite(mongoose))}`,
            )
          )
            seen.add(`${collection}.${name}`);
        },
      });
      await finish('new chat');
      await closeResponseScopes(mongoose, owner);
      restore();
      expect([...seen].sort()).toEqual([
        'conversations.findOneAndUpdate',
        'messages.findOneAndUpdate',
        'responsescopes.bulkWrite',
      ]);
    }));

  it.each(['isFill', 'isCommit', 'isFinal'] as const)(
    'keeps a deadline that is shortened right before %s',
    (step) =>
      scoped(async () => {
        await seed('stored chat');
        const deadline = new Date(Date.now() + 60_000);
        const match = { isFill, isCommit, isFinal }[step];
        const shortened = once(match, async () => {
          await createResponseRetention(mongoose)(owner, conversationId, deadline);
          await mongoose.models.Message.updateMany({ conversationId }, { expiredAt: deadline });
          await mongoose.models.Conversation.updateMany(
            { conversationId },
            { expiredAt: deadline },
          );
        });
        expect((await finish('stored chat')).ok).toBe(true);
        shortened.restore();
        expect(shortened.ran()).toBe(true);
        const rows = [
          ...(await messages().find({}).toArray()),
          ...(await chats().find({}).toArray()),
        ];
        expect(rows).toHaveLength(4);
        expect(rows.map((row) => row.expiredAt)).toEqual(rows.map(() => deadline));
      }),
  );

  describe.each(shapes)('when a stop hides a shortened deadline, %s', (shape) => {
    /** Reads the old deadline, loses to a shorter one, writes the chat anyway and stops. */
    const overwrite = async (deadline: Date) => {
      await seed(shape);
      const expiredAt = new Date(Date.now() + DAY);
      await createResponseRetention(mongoose)(owner, conversationId, expiredAt);
      const shortened = once(isFill, async () => {
        await createResponseRetention(mongoose)(owner, conversationId, deadline);
        await mongoose.models.Message.updateMany({ conversationId }, { expiredAt: deadline });
        await mongoose.models.Conversation.updateMany({ conversationId }, { expiredAt: deadline });
      });
      const final = once(isFinal, async () => {
        throw new Error('Server stopped');
      });
      await finish(shape).catch(() => undefined);
      final.restore();
      shortened.restore();
      expect([shortened.ran(), final.ran()]).toEqual([true, true]);
    };
    const written = async () => [
      ...(await messages()
        .find({ messageId: { $in: [inputId, replyId] } })
        .toArray()),
      ...(await chats().find({}).toArray()),
    ];

    it('applies it when the result is published after all', () =>
      scoped(async () => {
        const deadline = new Date(Date.now() + 60_000);
        await overwrite(deadline);
        expect((await finish(shape)).ok).toBe(true);
        const rows = await written();
        expect(rows).toHaveLength(3);
        expect(rows.map((row) => row.expiredAt)).toEqual(rows.map(() => deadline));
      }));

    it('expires every row it wrote when the deadline has passed', () =>
      scoped(async () => {
        await overwrite(new Date(Date.now() + 60_000));
        // A minute later. Only the scope and the response know the deadline that counts.
        const past = { $set: { expiredAt: new Date(Date.now() - 1000) } };
        const expiring = { expiredAt: { $exists: true } };
        await mongoose.connection.collection('responsescopes').updateMany(expiring, past);
        await responses().updateMany(expiring, past);
        expect(await finish(shape)).toEqual({ ok: false, code: 'response_conflict' });
        await repair();
        // The question of a paused run is not written again.
        const ids = [undefined, ...turn(shape).messages.map(({ messageId }) => messageId)];
        for (const row of (await written()).filter(({ messageId }) => ids.includes(messageId)))
          expect(row.expiredAt.getTime()).toBeLessThanOrEqual(Date.now());
        expect(await tickets().countDocuments({})).toBe(0);
      }));
  });

  it('cleans up after a deletion by a server that does not know the tickets', () =>
    scoped(async () => {
      await seed('new chat');
      const erased = once(isFill, async () => {
        await closeResponseScopes(mongoose, owner, [conversationId]);
        await responses().deleteMany({});
        await eraseChat();
      });
      const final = once(isFinal, async () => {
        throw new Error('Server stopped');
      });
      await finish('new chat').catch(() => undefined);
      final.restore();
      erased.restore();
      expect([erased.ran(), final.ran()]).toEqual([true, true]);
      expect(await messages().countDocuments({})).toBeGreaterThan(0);
      await repair();
      await expectErased();
      expect(await chats().countDocuments({})).toBe(0);
    }));

  it('continues when another finisher creates the chat while it looks for a schedule', () =>
    scoped(async () => {
      await seed('new chat');
      let created = false;
      const restore = interceptWrites(mongoose, {
        after: async ({ name, collection }) => {
          if (created || name !== 'findOneAndUpdate' || collection !== 'conversations') return;
          created = true;
          const final = once(isFinal, async () => {
            throw new Error('Server stopped');
          });
          await finish('new chat').catch(() => undefined);
          final.restore();
          expect(await chats().countDocuments({ conversationId })).toBe(1);
        },
      });
      expect((await finish('new chat')).ok).toBe(true);
      restore();
      expect(created).toBe(true);
      await expectPublished('new chat');
    }));

  it.each(['new chat', 'stored chat'] as const)(
    'does not write a chat again that a stopped finisher already wrote, %s',
    (shape) =>
      scoped(async () => {
        await seed(shape);
        const final = once(isFinal, async () => {
          throw new Error('Server stopped');
        });
        await finish(shape).catch(() => undefined);
        final.restore();
        await chats().updateOne({}, { $set: { agent_id: 'chosen since' } });
        expect((await finish(shape)).ok).toBe(true);
        expect(await chats().findOne({})).toMatchObject({ agent_id: 'chosen since' });
        await expectPublished(shape);
      }),
  );

  it.each(shapes)(
    'does not overwrite a chat changed since another finisher was done, %s',
    (shape) =>
      scoped(async () => {
        await seed(shape);
        // The first finisher wrote the chat and stopped, so this one repeats its work.
        const final = once(isFinal, async () => {
          throw new Error('Server stopped');
        });
        await finish(shape).catch(() => undefined);
        final.restore();
        let admissions = 0;
        let changed = false;
        const restore = interceptWrites(mongoose, {
          after: async ({ name, collection }) => {
            if (changed || name !== 'findOneAndUpdate' || collection !== 'chatpublicationrepairs')
              return;
            admissions += 1;
          },
          before: async (write) => {
            if (changed || admissions === 0 || !(isCommit(write) || isFinal(write))) return;
            changed = true;
            expect((await finish(shape)).ok).toBe(true);
            await mongoose.models.Conversation.updateOne(
              { conversationId },
              { $set: { agent_id: 'chosen since' } },
            );
          },
        });
        expect((await finish(shape)).ok).toBe(false);
        restore();
        expect(changed).toBe(true);
        expect(await chats().findOne({})).toMatchObject({ agent_id: 'chosen since' });
        await expectPublished(shape);
      }),
  );

  it('gives a new chat the deadline of its response', () =>
    scoped(async () => {
      await seed('new chat');
      const expiredAt = new Date(Date.now() + 60_000);
      await responses().updateOne({}, { $set: { expiredAt, isTemporary: true } });
      expect((await finish('new chat')).ok).toBe(true);
      for (const row of [...(await messages().find({}).toArray()), await chats().findOne({})])
        expect(row).toMatchObject({ expiredAt, isTemporary: true });
    }));

  it('keeps what the prompt announced with a message of the person', () =>
    scoped(async () => {
      const contextUpdates = [{ key: 'memory', value: 'green paint' }];
      const announced = turn('new chat');
      announced.messages[0] = { ...announced.messages[0], contextUpdates };
      await seed('new chat');
      expect((await storage.finishTerminal(owner, replyId, 3, receipt, announced)).ok).toBe(true);
      const [question, answer] = await Promise.all(
        [inputId, replyId].map((messageId) => messages().findOne({ messageId })),
      );
      expect(question).toMatchObject({ contextUpdates });
      expect(answer).not.toHaveProperty('contextUpdates');
    }));

  it('dates only a chat it stores itself by the start that came with the turn', () =>
    scoped(async () => {
      const createdAtOnInsert = new Date('2026-08-25T10:00:00.123Z');
      const publish = (shape: Shape) =>
        storage.finishTerminal(owner, replyId, 3, receipt, { ...turn(shape), createdAtOnInsert });
      await seed('new chat');
      expect((await publish('new chat')).ok).toBe(true);
      expect(await chats().findOne({ conversationId })).toMatchObject({
        createdAt: createdAtOnInsert,
      });

      for (const rows of [messages(), chats(), responses()]) await rows.deleteMany({});
      await seed('stored chat');
      const stored = await chats().findOne({ conversationId });
      expect((await publish('stored chat')).ok).toBe(true);
      expect(await chats().findOne({ conversationId })).toMatchObject({
        createdAt: stored?.createdAt,
      });
    }));

  it('releases the bookmarks of a chat its turn converts', () =>
    scoped(async () => {
      await seed('stored chat');
      await chats().updateOne({}, { $set: { tags: ['probe-tag'], isTemporary: false } });
      const tags = mongoose.models.ConversationTag;
      await tags.deleteMany({});
      await tags.create({ user: owner.userId, tag: 'probe-tag', count: 2, position: 0 });
      const writes = turn('stored chat');
      writes.context.interfaceConfig = {
        retentionMode: RetentionMode.EPHEMERAL,
        temporaryChatRetention: 24,
      };
      expect((await storage.finishTerminal(owner, replyId, 3, receipt, writes)).ok).toBe(true);
      expect(await chats().findOne({})).toMatchObject({ isTemporary: true, tags: [] });
      expect(await tags.findOne({ tag: 'probe-tag' }).lean()).toMatchObject({ count: 1 });
    }));

  it('refuses a chat that a fixed schedule holds, and stamps its claim otherwise', () =>
    scoped(async () => {
      await seed('stored chat');
      await chats().updateOne({}, { $set: { fixedScheduleHold: 'occurrence' } });
      await expect(finish('stored chat')).rejects.toThrow(FixedScheduleConflict);
      expect(await messages().countDocuments({})).toBe(1);
      expect(await tickets().countDocuments({})).toBe(0);
      await chats().updateOne({}, { $unset: { fixedScheduleHold: 1 } });
      expect((await finish('stored chat')).ok).toBe(true);
      expect((await chats().findOne({}))?.fixedScheduleClaim).toEqual(expect.any(String));
      await expectPublished('stored chat');
    }));

  it('leaves the same chat when a second finisher joins before any single write', () =>
    scoped(async () => {
      await seed('new chat');
      const restoreSeed = await capture();
      for (let count = 0, last = 1, joined = true; joined; last++) {
        if (last > 1) await restoreSeed();
        count = 0;
        joined = false;
        const restore = interceptWrites(mongoose, {
          before: async () => {
            if (joined || ++count !== last) return;
            joined = true;
            await finish('new chat');
          },
        });
        await finish('new chat');
        restore();
        await expectPublished('new chat');
        expect(await chats().findOne({})).not.toHaveProperty('fixedScheduleClaim');
        expect(await tickets().countDocuments({})).toBe(0);
      }
    }));

  it('cleans up after a finisher that came too late and stopped with its ticket open', () =>
    scoped(async () => {
      await seed('new chat');
      let finished = false;
      const stop = interceptWrites(mongoose, {
        before: async ({ name }) => {
          if (finished && name !== 'insertOne') throw new Error('Server stopped');
        },
      });
      const late = once(
        ({ name, collection }) => collection === 'chatpublicationrepairs' && name === 'insertOne',
        async () => {
          await finish('new chat');
          finished = true;
        },
      );
      await expect(finish('new chat')).rejects.toThrow('Server stopped');
      late.restore();
      stop();
      expect(await tickets().countDocuments({})).toBe(1);
      await repair();
      await expectPublished('new chat');
      expect(await chats().findOne({})).not.toHaveProperty('fixedScheduleClaim');
    }));

  it('lets a finisher complete when a hold refuses another one before any single write', () =>
    scoped(async () => {
      await seed('stored chat');
      const restoreSeed = await capture();
      for (let count = 0, last = 1, joined = true; joined; last++) {
        if (last > 1) await restoreSeed();
        count = 0;
        joined = false;
        const restore = interceptWrites(mongoose, {
          before: async () => {
            if (joined || ++count !== last) return;
            joined = true;
            await chats().updateOne({}, { $set: { fixedScheduleHold: 'occurrence' } });
            await finish('stored chat').catch((error: unknown) => {
              expect(error).toBeInstanceOf(FixedScheduleConflict);
            });
            await chats().updateOne({}, { $unset: { fixedScheduleHold: 1 } });
          },
        });
        await finish('stored chat');
        restore();
        // Whoever lost its ticket to the refused one starts over, as the recovery scan does.
        await finish('stored chat');
        await expectPublished('stored chat');
      }
    }));

  it('keeps the recovery record of a stopped server when a hold refuses who opened it', () =>
    scoped(async () => {
      await seed('stored chat');
      const isClaim = ({ collection, args }: DatabaseWrite) =>
        collection === 'conversations' && JSON.stringify(args[1]).includes('fixedScheduleClaim');
      const claim = once(isClaim, async () => {
        const final = once(isFinal, async () => {
          throw new Error('Server stopped');
        });
        await expect(finish('stored chat')).rejects.toThrow('Server stopped');
        final.restore();
        await chats().updateOne({}, { $set: { fixedScheduleHold: 'occurrence' } });
      });
      await expect(finish('stored chat')).rejects.toThrow(FixedScheduleConflict);
      claim.restore();
      expect(await tickets().countDocuments({})).toBe(1);
      await chats().updateOne({}, { $unset: { fixedScheduleHold: 1 } });
      expect((await finish('stored chat')).ok).toBe(true);
      await expectPublished('stored chat');
    }));

  it('lists only results that were staged a while ago, through the status index', async () => {
    await scoped(() => seed('new chat'));
    const list = (before: Date, limit = 10) =>
      runAsSystem(() => storage.listPendingTerminals(undefined, limit, before));
    expect((await list(new Date(Date.now() - 60_000))).responses).toEqual([]);
    expect((await list(new Date(Date.now() + 1000))).responses).toEqual([
      { ...owner, responseId: replyId },
    ]);
    await expect(
      scoped(() => storage.listPendingTerminals(undefined, 10, new Date())),
    ).rejects.toThrow('system context');
    const plan = await responses()
      .find({ status: 'materializing', pendingTerminal: { $exists: true } })
      .sort({ _id: 1 })
      .explain('queryPlanner');
    expect(JSON.stringify(plan)).toContain('status_1__id_1');
    await scoped(() => finish('new chat'));
    expect((await list(new Date(Date.now() + 1000))).responses).toEqual([]);
  });

  it('erases a chat that a run wrote between the deletion of the chats and of the account', () =>
    scoped(async () => {
      await mongoose.models.User.create({
        _id: owner.userId,
        email: 'leaver@example.com',
        provider: 'local',
        tenantId: owner.tenantId,
      });
      await seed('new chat');
      const { getMessages, deleteMessages } = createMessageMethods(mongoose);
      await createConversationMethods(mongoose, { getMessages, deleteMessages }).deleteConvos(
        owner.userId,
        {},
        { allowEmpty: true },
      );
      await deleteMessages({ user: owner.userId });
      expect((await finish('new chat')).ok).toBe(true);
      const { deletedCount } = await createUserMethods(mongoose).deleteUserById(owner.userId);
      expect(deletedCount).toBe(1);
      expect(await chats().countDocuments({})).toBe(0);
      expect(await messages().countDocuments({})).toBe(0);
    }));

  if (topology === 'standalone') return;

  describe.each(shapes)('beside a server that still finishes in a transaction, %s', (shape) => {
    it('stores the same documents', () =>
      scoped(async () => {
        const snapshot = async () => {
          const rows = [
            ...(await messages().find({}).sort({ messageId: 1 }).toArray()),
            ...(await chats().find({}).toArray()),
            ...(await responses().find({}).toArray()),
          ];
          return rows.map((row) => {
            const parts = Object.entries(row).map(([key, value]) => {
              if (value instanceof Date || ['_id', 'fixedScheduleClaim'].includes(key))
                return [key, typeof value];
              return [key, key === 'messages' ? value.length : value];
            });
            return Object.fromEntries(parts);
          });
        };
        await seed(shape);
        expect(await finishInTransaction(shape)).toBe(true);
        const expected = await snapshot();
        for (const rows of [messages(), chats(), responses()]) await rows.deleteMany({});
        await seed(shape);
        expect((await finish(shape)).ok).toBe(true);
        expect(await snapshot()).toEqual(expected);
      }));

    it('publishes once when that server finishes before any single write of this one', () =>
      scoped(async () => {
        await seed(shape);
        const restoreSeed = await capture();
        let index = 1;
        for (; ; index++) {
          if (index > 1) await restoreSeed();
          let count = 0;
          let other: boolean | undefined;
          const restore = interceptWrites(mongoose, {
            before: async () => {
              if (++count === index) other = await finishInTransaction(shape);
            },
          });
          const result = await finish(shape);
          restore();
          // The last write removes the ticket of a response this server has finished itself.
          expect(result.ok).toBe(other !== true);
          await repair();
          await expectPublished(shape);
          if (other === undefined) break;
        }
        expect(index).toBeGreaterThan(5);
      }));
  });
});
