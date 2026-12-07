import mongoose from 'mongoose';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { playgroundHistory, PlaygroundHistoryBusy } from './playgroundHistory';
import { createMessageMethods, CLIENT_MESSAGE_SELECT } from './message';
import { createSharedLinkModel } from '~/models/sharedLink';
import { createConversationModel } from '~/models/convo';
import { createMessageModel } from '~/models/message';
import { createShareMethods } from './share';

/** Gate the real driver's awaited I/O only for the scheduled actor. Other actors
 * use the same collections and connection without inheriting its pause. */
function scheduler() {
  const actor = new AsyncLocalStorage<(name: string) => Promise<void>>();
  const restore: (() => void)[] = [];
  function wrap(target: object, names: string[]) {
    for (const name of names) {
      const original = Object.getOwnPropertyDescriptor(target, name);
      const implementation = Reflect.get(target, name);
      Object.defineProperty(target, name, {
        configurable: true,
        value: async function (this: object, ...args: unknown[]) {
          const step = actor.getStore();
          if (step) await actor.exit(() => step(name));
          return actor.exit(() => Reflect.apply(implementation, this, args));
        },
      });
      restore.push(() => {
        if (original) Object.defineProperty(target, name, original);
        else Reflect.deleteProperty(target, name);
      });
    }
  }
  wrap(mongoose.mongo.Collection.prototype, [
    'findOne',
    'distinct',
    'insertOne',
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'deleteOne',
    'deleteMany',
    'countDocuments',
  ]);
  wrap(mongoose.mongo.AbstractCursor.prototype, ['toArray', 'next']);
  return { actor, restore: () => restore.reverse().forEach((fn) => fn()) };
}

describe.each(['standalone', 'replica set'])('playground interleavings on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const Conversation = createConversationModel(db);
  const Message = createMessageModel(db);
  const Share = createSharedLinkModel(db);
  const history = playgroundHistory(Conversation, Message);
  const methods = createMessageMethods(db, {
    readPlaygroundHistory: history.read,
    readPlaygroundMessage: history.readMessage,
  });
  const shares = createShareMethods(db);
  let database: MongoMemoryServer | MongoMemoryReplSet;

  beforeAll(async () => {
    database =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(database.getUri(), { monitorCommands: true });
    await Promise.all([Conversation.init(), Message.init(), Share.init()]);
  });
  afterAll(async () => {
    await db.disconnect();
    await database?.stop();
  });

  it('keeps untouched default-off driver commands identical to ordinary message readers', async () => {
    const scope = { user: 'baseline', conversationId: 'baseline' };
    await Conversation.create({ ...scope, endpoint: 'agents' });
    const identity = { ...scope, messageId: 'ordinary' };
    await Message.create(identity);
    const ordinary = createMessageMethods(db);
    const client = db.connection.getClient();
    const commands: string[] = [];
    const capture = (event: { commandName: string }) => commands.push(event.commandName);
    client.on('commandStarted', capture);
    const count = async (reader: typeof methods) => {
      const result: string[][] = [];
      for (const run of [
        () => reader.getMessages(scope, CLIENT_MESSAGE_SELECT),
        () => reader.getMessages(scope),
        () => reader.getMessagesByCursor(scope),
        () => reader.getBranchLinks(scope),
        () => reader.getMessage(identity),
      ]) {
        commands.length = 0;
        await run();
        result.push([...commands]);
      }
      return result;
    };
    try {
      const baseline = await count(ordinary);
      expect(baseline.every((calls) => calls.includes('find'))).toBe(true);
      expect(await count(methods)).toEqual(baseline);
    } finally {
      client.off('commandStarted', capture);
    }
  });

  it('crosses real writer and repair I/O with history readers and a subsequent publication', async () => {
    const gate = scheduler();
    let scenario = 0;
    async function run(pause: number, recovering: boolean) {
      const scope = { user: String(++scenario), conversationId: String(scenario) };
      const shareId = 'share-' + scenario;
      await Conversation.create({ ...scope, endpoint: 'agents' });
      const [parent, child] = await Message.create([
        { ...scope, messageId: 'parent', text: 'parent' },
        { ...scope, messageId: 'child', parentMessageId: 'parent', text: 'child' },
      ]);
      await Share.create({ ...scope, shareId, messages: [parent._id, child._id] });
      const turn = (id: string, base: string | null) => ({
        action: 'insert' as const,
        target: 'parent',
        requestId: id,
        base,
        messageId: id,
        rowId: new db.Types.ObjectId(),
        role: 'user' as const,
        text: id,
        tokenCount: 1,
      });
      const expire = () =>
        Conversation.updateOne(
          { ...scope, playgroundPublication: { $ne: null } },
          { $set: { 'playgroundPublication.until': new Date(0) } },
        );
      let published = [
        ['child', 'parent'],
        ['parent', ''],
      ];
      const publicEdges = async () => {
        const shared = await shares.getSharedMessages(shareId);
        if (!shared) throw new Error('Expected published branch');
        const byId = new Map(shared.messages.map((row) => [row.messageId, row.text]));
        return shared.messages
          .map((row) => [row.text, byId.get(row.parentMessageId ?? '') ?? ''])
          .sort();
      };
      const readers = async () => {
        const owner = Conversation.findOne(scope)
          .select('+playgroundSequence +playgroundPublication messageHistoryRevision')
          .lean()
          .exec();
        const transcript = await methods.getMessages(scope, CLIENT_MESSAGE_SELECT, {
          ownership: owner,
        });
        const graph = (rows: { messageId: string; parentMessageId?: string | null }[]) =>
          rows.map((row) => [row.messageId, row.parentMessageId ?? '']).sort();
        for (const rows of [
          transcript,
          await methods.getMessages(scope),
          (await methods.getMessagesByCursor(scope)).messages,
          await methods.getBranchLinks(scope),
        ]) {
          const byId = new Map(rows.map((row) => [row.messageId, row.parentMessageId]));
          const chain = new Set<string>();
          let id: string | null | undefined = 'child';
          while (id) {
            expect(chain.has(id)).toBe(false);
            expect(byId.has(id)).toBe(true);
            chain.add(id);
            id = byId.get(id);
          }
          expect(chain.size).toBe(rows.length);
          expect(graph(rows)).toEqual(graph(transcript));
        }
        expect(
          (await methods.getMessage({ user: scope.user, messageId: 'child' }))?.parentMessageId,
        ).toEqual(transcript.find((row) => row.messageId === 'child')?.parentMessageId);
        expect(await publicEdges()).toEqual(published);
      };
      let steps = 0;
      const first = turn('first', null);
      if (recovering) {
        const crash = new Error('test crash after publication');
        await expect(
          gate.actor.run(
            async () => {
              const current = await Conversation.findOne(scope)
                .select('+playgroundPublication')
                .lean();
              if (current?.playgroundPublication?.published) throw crash;
            },
            () => history.write(scope, first, async () => {}),
          ),
        ).rejects.toBe(crash);
        await expire();
      }
      let crossed = false;
      await gate.actor.run(
        async () => {
          if (++steps !== pause) return;
          crossed = true;
          await readers();
          await expire();
          await history.repair(100);
          const state = await Conversation.findOne(scope).lean();
          const next = turn('successor', state?.messageHistoryRevision ?? null);
          expect(await history.write(scope, next, async () => {})).toEqual({
            messageId: 'successor',
          });
          await readers();
          await shares.updateSharedLink(scope.user, shareId, 'child');
          const privateRows = await methods.getBranchLinks(scope);
          published = privateRows.map((row) => [row.messageId, row.parentMessageId ?? '']).sort();
          expect(await publicEdges()).toEqual(published);
        },
        async () => {
          if (recovering) await history.repair(100);
          else {
            try {
              await history.write(scope, first, async () => {});
            } catch (error) {
              if (!(error instanceof PlaygroundHistoryBusy)) throw error;
            }
          }
        },
      );
      if (pause) expect(crossed).toBe(true);
      await readers();
      return steps;
    }
    try {
      for (const recovering of [false, true]) {
        const count = await run(0, recovering);
        expect(count).toBeGreaterThan(5);
        for (let step = 1; step <= count; step++) await run(step, recovering);
      }
    } finally {
      gate.restore();
    }
  }, 180000);
});
