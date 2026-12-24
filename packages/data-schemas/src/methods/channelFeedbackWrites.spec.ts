import mongoose from 'mongoose';
import type { ChannelFeedbackVote, ChannelReplyMapping } from 'librechat-data-provider';
import type { ChannelFeedbackEventRecord, ChannelFeedbackLedger } from '~/models/channelFeedback';
import type { ChannelFeedbackStorage } from './channelFeedback';
import type { ChannelRunStorage } from './channelRun';
import type { AgentChannelMethods } from './channel';
import {
  interceptWrites,
  overtaken,
  snapshotCollections,
  stopAfter,
  topologies,
} from './test-helpers';
import {
  closeResponseScopes,
  createResponseRetention,
  eraseResponseRecords,
} from './responseScope';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { eraseChannelPersistenceForUser } from './channelErasure';
import { createChannelFeedbackStorage } from './channelFeedback';
import { createSlackDispatchStorage } from './slackDispatch';
import { createSlackRouteStorage } from './slackRoute';
import { createChannelRunStorage } from './channelRun';
import { createAgentChannelMethods } from './channel';
import { createModels } from '~/models';

jest.setTimeout(180_000);

const tenantId = 'feedback-tenant';
const DAY = 24 * 60 * 60 * 1000;
const [creator, member] = ['c'.repeat(24), 'a'.repeat(24)];
const owner = { userId: member, tenantId };
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const rows = (name: string) => mongoose.models[name].collection;
let storage: ChannelFeedbackStorage;
let channels: AgentChannelMethods;
let runs: ChannelRunStorage;

const mapping: ChannelReplyMapping = {
  tenantId,
  channelId: 'channel',
  channelRevision: 'v1',
  teamId: 'T1',
  agentId: 'agent',
  externalMessageKey: 'C1:reply',
  runId: 'run',
  responseId: 'response',
  messageId: 'response',
  conversationId: 'conversation',
  principalId: member,
  traceId: 'trace',
  centralTraceExportEnabled: false,
};
const event = (eventId = 'one', eventTimestampUs = 1): ChannelFeedbackEventRecord => ({
  tenantId,
  channelId: mapping.channelId,
  eventId,
  digest: eventId,
  ledgerKey: 'ledger',
  mapping,
  rating: 'thumbsUp',
  processed: false,
  event: {
    eventId,
    eventTimestampUs,
    externalMessageKey: mapping.externalMessageKey,
    externalUserId: 'U1',
    reaction: 'thumbsup',
    action: 'added',
  },
});
const vote = ({ event: source, rating }: ChannelFeedbackEventRecord): ChannelFeedbackVote => ({
  reaction: source.reaction,
  externalMessageKey: source.externalMessageKey,
  rating,
  active: true,
  eventId: source.eventId,
  eventTimestampUs: source.eventTimestampUs,
});
const ledger = (revision = 0, ...events: ChannelFeedbackEventRecord[]): ChannelFeedbackLedger => ({
  tenantId,
  key: 'ledger',
  mapping,
  externalUserId: 'U1',
  scoreId: 'score',
  votes: events.map(vote),
  revision,
  rating: events.length ? 'thumbsUp' : null,
  exportStatus: 'pending',
  retryAtMs: 0,
});

/** The deletions as they run in production: closed first, then swept. */
const eraseAccount = async (userId: string) => {
  await closeResponseScopes(mongoose, { userId, tenantId });
  await eraseResponseRecords(mongoose, { userId, tenantId });
  await eraseChannelPersistenceForUser(mongoose, { userId, tenantId });
};
const deletions = {
  'the account': () => eraseAccount(member),
  "the channel's creator": () => eraseAccount(creator),
  'the conversation': async () => {
    await closeResponseScopes(mongoose, owner, [mapping.conversationId]);
    await eraseResponseRecords(mongoose, owner, [mapping.conversationId]);
  },
  'the channel': () => channels.deleteAgentChannel(mapping.channelId, creator),
};
const writers = {
  'a reply': {
    name: 'ChannelReply',
    write: (): Promise<unknown> => storage.putChannelReply(mapping),
  },
  'a vote': {
    name: 'ChannelFeedbackEvent',
    write: (): Promise<unknown> => storage.admitChannelFeedbackEvent(event()),
  },
  'a rating': {
    name: 'ChannelFeedback',
    write: (): Promise<unknown> => storage.ensureChannelFeedback(ledger()),
  },
};
const stored = async () => {
  const counts = await Promise.all(
    ['ChannelReply', 'ChannelFeedbackEvent', 'ChannelFeedback'].map((name) =>
      rows(name).countDocuments({}),
    ),
  );
  return counts.reduce((sum, count) => sum + count);
};
const maintain = () =>
  runAsSystem(async () => {
    for (let round = 0; await runs.eraseLateRows(1); round++)
      if (round > 20) throw new Error('The cleanup makes no progress');
  });
/** The receipts of votes, by event: kept for good, about to expire, or not processed yet. */
const receipts = async () => {
  const states: Record<string, string> = {};
  for (const row of await rows('ChannelFeedbackEvent').find({}).toArray()) {
    const kept = row.receiptExpiresAt ? 'expires' : 'kept';
    states[row.eventId] = row.processed ? kept : 'open';
  }
  return states;
};

const mutableCollections = [
  'Message',
  'AgentChannel',
  'ChannelScope',
  'ResponseScope',
  'ChannelReply',
  'ChannelFeedbackEvent',
  'ChannelFeedback',
] as const;

let resetPrepared: () => Promise<void>;
const prepare = () => resetPrepared();

const seedInitial = async () => {
  await Promise.all(mutableCollections.map((name) => rows(name).deleteMany({})));
  await Promise.all([
    channels.createAgentChannel({
      tenantId,
      channelId: mapping.channelId,
      agentId: mapping.agentId,
      revision: mapping.channelRevision,
      createdBy: creator,
      type: 'slack',
      status: 'active',
      credentialMode: 'shared',
      slack: { teamId: mapping.teamId, appId: 'A1', botUserId: 'BOT' },
    }),
    rows('Message').insertOne({
      tenantId,
      user: member,
      conversationId: mapping.conversationId,
      messageId: mapping.messageId,
      isCreatedByUser: false,
      sender: 'Agent',
      endpoint: 'agents',
      model: mapping.agentId,
      text: 'answer',
    }),
  ]);
};

const useTopology = (topology: 'standalone' | 'replica set') => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies[topology]();
    stop = server.stop;
    await mongoose.connect(server.uri, { autoIndex: false });
    createModels(mongoose);
    createSlackRouteStorage(mongoose);
    runs = createChannelRunStorage(mongoose);
    channels = createAgentChannelMethods(mongoose);
    storage = createChannelFeedbackStorage(mongoose);
    await scoped(seedInitial);
    resetPrepared = await snapshotCollections(mongoose, mutableCollections);
  });
  beforeEach(() => scoped(prepare));
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });

  it('really is the topology the suite names, and Slack is ready on it', async () => {
    const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
    expect(Boolean(hello.setName)).toBe(topology === 'replica set');
    await createSlackDispatchStorage(mongoose).ready();
    const indexes = await rows('ChannelRun').indexes();
    expect(indexes.map(({ name }) => name)).toContain('channel_run_shared_discovery');
  });
};

describe('on a standalone', () => {
  useTopology('standalone');

  describe.each(Object.keys(writers) as Array<keyof typeof writers>)(
    'when %s is stored',
    (kind) => {
      const { name, write } = writers[kind];

      it.each(Object.keys(deletions) as Array<keyof typeof deletions>)(
        'keeps nothing while %s is deleted',
        (deleted) =>
          scoped(async () => {
            for (let index = 1, ran = true; ran; index++) {
              for (let last = 1, stopped = true; stopped; last++) {
                await prepare();
                const result = await overtaken(mongoose, index, last, deletions[deleted], write, {
                  reads: true,
                });
                ran = result.ran;
                stopped = result.stopped;
                if (!ran) break;
                if (stopped) await maintain();
                // Later on it may also have been stored in time; the deletion removes it then.
                else if (index === 1)
                  expect(result.outcome).toEqual({
                    error: 'Channel feedback authority unavailable',
                  });
                expect(await stored()).toBe(0);
              }
            }
            expect(await stored()).toBe(1);
          }),
      );

      it('never outlives its conversation, whose deadline is shortened meanwhile', () =>
        scoped(async () => {
          const deadline = new Date(Date.now() + DAY);
          const shorten = () =>
            createResponseRetention(mongoose)(owner, mapping.conversationId, deadline);
          for (let index = 1, ran = true; ran; index++) {
            for (let last = 1, stopped = true; stopped; last++) {
              await prepare();
              const result = await overtaken(mongoose, index, last, shorten, write, {
                reads: true,
              });
              ran = result.ran;
              stopped = result.stopped;
              if (!ran) break;
              if (stopped) await maintain();
              for (const row of await rows(name).find({}).toArray())
                expect(row.expiredAt).toEqual(deadline);
              if (!stopped) expect(await stored()).toBe(1);
            }
          }
        }));

      it('is found by a deadline whose server stopped before the end', () =>
        scoped(async () => {
          const deadline = new Date(Date.now() + DAY);
          for (let last = 1, stopped = true; stopped; last++) {
            await prepare();
            stopped = await stopAfter(mongoose, last, () =>
              createResponseRetention(mongoose)(owner, mapping.conversationId, deadline),
            );
            const scope = await rows('ResponseScope').findOne({ deadline });
            await write();
            expect((await rows(name).findOne({}))?.expiredAt).toEqual(scope ? deadline : undefined);
          }
        }));

      it('keeps the deadline of its message even when the writer stops', () =>
        scoped(async () => {
          const expiredAt = new Date(Date.now() + DAY);
          for (let last = 1, stopped = true; stopped; last++) {
            await prepare();
            await rows('Message').updateOne({}, { $set: { expiredAt } });
            stopped = await stopAfter(mongoose, last, write);
            await maintain();
            for (const row of await rows(name).find({}).toArray())
              expect(row.expiredAt).toEqual(expiredAt);
          }
          expect(await stored()).toBe(1);
        }));

      /** Runs `event` in full right before the row is stored, and stops the writer behind it. */
      const storeLate = async (event: () => Promise<unknown>) => {
        let phase: 'before' | 'during' | 'after' = 'before';
        const restore = interceptWrites(mongoose, {
          before: async ({ collection }) => {
            if (phase !== 'before' || collection !== rows(name).collectionName) return;
            phase = 'during';
            await event();
            phase = 'after';
          },
          after: ({ collection }) => {
            if (phase === 'after' && collection === rows(name).collectionName)
              throw new Error('Server stopped');
          },
        });
        const outcome = await write().catch((error: Error) => error.message);
        restore();
        expect(outcome).toBe('Server stopped');
        expect(await rows(name).countDocuments({ unchecked: true })).toBe(1);
      };

      it.each(Object.keys(deletions) as Array<keyof typeof deletions>)(
        'is erased by the cleanup when %s is deleted before it is stored and its writer stops',
        (deleted) =>
          scoped(async () => {
            await storeLate(deletions[deleted]);
            await maintain();
            expect(await rows(name).countDocuments({})).toBe(0);
          }),
      );

      it('keeps the deadline it missed when its writer stops after storing it', () =>
        scoped(async () => {
          const deadline = new Date(Date.now() + DAY);
          await storeLate(() =>
            createResponseRetention(mongoose)(owner, mapping.conversationId, deadline),
          );
          expect((await rows(name).findOne({}))?.expiredAt).toBeUndefined();
          await maintain();
          const rowsLeft = await rows(name).find({}).toArray();
          expect(rowsLeft).toHaveLength(1);
          expect(rowsLeft[0]).toMatchObject({ expiredAt: deadline });
          expect(rowsLeft[0].unchecked).toBeUndefined();
        }));

      it('is stored once when it arrives several times at once', () =>
        scoped(async () => {
          const results = await Promise.all(Array.from({ length: 8 }, () => write()));
          expect(results.every(Boolean)).toBe(true);
          expect(await stored()).toBe(1);
          expect(await rows(name).countDocuments({ unchecked: true })).toBe(0);
        }));

      it('returns the row of a server that was faster, where the database reports the conflict', () =>
        scoped(async () => {
          let raced = false;
          const restore = interceptWrites(mongoose, {
            before: async ({ collection }) => {
              if (raced || collection !== rows(name).collectionName) return;
              raced = true;
              await write();
              throw new mongoose.mongo.MongoServerError({ code: 11000, errmsg: 'duplicate key' });
            },
          });
          try {
            expect(await write()).toMatchObject({ tenantId });
          } finally {
            restore();
          }
          expect(raced).toBe(true);
          expect(await stored()).toBe(1);
        }));

      it('can be repeated after a stop behind any single write', () =>
        scoped(async () => {
          for (let last = 1, stopped = true; stopped; last++) {
            await prepare();
            stopped = await stopAfter(mongoose, last, write);
            await maintain();
            expect(await rows(name).countDocuments({ unchecked: true })).toBe(0);
            await write();
            expect(await stored()).toBe(1);
          }
        }));
    },
  );

  describe('when a vote counts', () => {
    const [one, two] = [event('one', 1), event('two', 2)];
    /** What the service does with one vote; the second one replaces the first. */
    const count = async (record: ChannelFeedbackEventRecord) => {
      await storage.admitChannelFeedbackEvent(record);
      await project(record);
    };
    const project = (record: ChannelFeedbackEventRecord) =>
      storage.withAuthority(mapping, async (active) => {
        const current = await active.ensureChannelFeedback(ledger());
        const [previous] = current.votes;
        if (!previous || previous.eventTimestampUs < record.event.eventTimestampUs) {
          const next = ledger(current.revision + 1, record);
          if (!(await active.saveChannelFeedback(next, current.revision)))
            throw new Error('Vote changed');
        }
        await active.markChannelFeedbackEvent(record);
      });

    it('saves only one of several changes of the same revision', () =>
      scoped(async () => {
        await storage.ensureChannelFeedback(ledger());
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            storage.saveChannelFeedback(ledger(1, event(`vote-${index}`)), 0),
          ),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
      }));

    it('stays open for the worker until everything that follows from it is written', () =>
      scoped(async () => {
        await prepare();
        await count(one);
        const reset = await snapshotCollections(mongoose, mutableCollections);
        for (let last = 1, stopped = true; stopped; last++) {
          await reset();
          stopped = await stopAfter(mongoose, last, () => count(two));
          const state = await receipts();
          if (state.two !== 'open' && state.two)
            expect(state).toEqual({ one: 'expires', two: 'kept' });
          const open = await storage.pendingChannelFeedbackEvents(tenantId, 10);
          for (const record of open) await project(record);
          if (!state.two) await count(two);
          expect(await receipts()).toEqual({ one: 'expires', two: 'kept' });
          expect(await rows('ChannelFeedback').findOne({})).toMatchObject({
            revision: 2,
            votes: [expect.objectContaining({ eventId: 'two' })],
          });
        }
      }));

    it('sorts the receipts by the newest vote when a second one is faster', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await prepare();
          const result = await overtaken(
            mongoose,
            index,
            Infinity,
            () => count(two),
            () => count(one),
            {
              reads: true,
            },
          );
          ran = result.ran;
          if (!ran) break;
          // One that lost the race stays open, and the worker repeats it.
          for (const record of await storage.pendingChannelFeedbackEvents(tenantId, 10))
            await project(record);
          if (!('result' in result.outcome)) await count(one);
          expect(await receipts()).toEqual({ one: 'expires', two: 'kept' });
          expect((await rows('ChannelFeedback').findOne({}))?.votes).toEqual([
            expect.objectContaining({ eventId: 'two' }),
          ]);
        }
      }));

    it.each([false, true])(
      'never lets the newest receipt expire when the other server stops (counted before: %s)',
      (before) =>
        scoped(async () => {
          let reset = prepare;
          if (before) {
            await prepare();
            await count(one);
            reset = await snapshotCollections(mongoose, mutableCollections);
          }
          for (let index = 1, ran = true; ran; index++) {
            for (let last = 1, stopped = true; stopped; last++) {
              await reset();
              const result = await overtaken(
                mongoose,
                index,
                last,
                () => count(two),
                () => (before ? project(one) : count(one)),
                { reads: true },
              );
              ran = result.ran;
              stopped = result.stopped;
              if (!ran) break;
              // The worker only sees open votes, so the others have to be right already.
              const state = await receipts();
              expect(state.two).toBe('kept');
              expect(state.one).not.toBe('kept');
            }
          }
        }),
    );

    it('keeps the rating of a processed vote when the channel is paused meanwhile', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await prepare();
          const result = await overtaken(
            mongoose,
            index,
            Infinity,
            () =>
              rows('AgentChannel').updateOne(
                {},
                { $set: { status: 'disabled', revision: 'next' } },
              ),
            () => count(one),
            { reads: true },
          );
          ran = result.ran;
          await maintain();
          const rating = await rows('ChannelFeedback').findOne({});
          if ((await receipts()).one === 'kept')
            expect(rating?.votes).toEqual([expect.objectContaining({ eventId: 'one' })]);
          for (const name of ['ChannelFeedbackEvent', 'ChannelFeedback'])
            expect(await rows(name).countDocuments({ unchecked: true })).toBe(0);
        }
      }));

    it('replaces only votes with the same reaction, whichever name it has', () =>
      scoped(async () => {
        const named = (record: ChannelFeedbackEventRecord, reaction: string) => ({
          ...record,
          event: { ...record.event, reaction },
        });
        const votes = [
          named(one, '+1'),
          named(event('other', 1), 'thumbsdown'),
          named(two, 'thumbsup'),
        ];
        for (const vote of votes) await storage.admitChannelFeedbackEvent(vote);
        await storage.ensureChannelFeedback(ledger());
        await storage.saveChannelFeedback(ledger(1, votes[1], votes[2]), 0);
        for (const vote of votes) await storage.markChannelFeedbackEvent(vote);
        expect(await receipts()).toEqual({ one: 'expires', other: 'kept', two: 'kept' });
      }));

    it('is not brought back by a late save, mark or export', () =>
      scoped(async () => {
        await count(one);
        const reset = await snapshotCollections(mongoose, mutableCollections);
        const current = (await storage.getChannelFeedback(tenantId, 'ledger'))!;
        const now = Date.now();
        const late = {
          save: (): Promise<unknown> => storage.saveChannelFeedback(ledger(2, two), 1),
          mark: (): Promise<unknown> => storage.markChannelFeedbackEvent(one),
          claim: (): Promise<unknown> =>
            storage.claimChannelFeedbackExport(current, 'lease', now, now + 1000),
          finish: (): Promise<unknown> =>
            storage.finishChannelFeedbackExport(current, 'lease', true, now, now),
        };
        for (const work of Object.values(late)) {
          for (let index = 1, ran = true; ran; index++) {
            await reset();
            ({ ran } = await overtaken(
              mongoose,
              index,
              Infinity,
              deletions['the conversation'],
              work,
              { reads: true },
            ));
            if (ran) expect(await stored()).toBe(0);
          }
        }
      }));
  });

  it('makes no write for a reply whose channel is paused', () =>
    scoped(async () => {
      await rows('AgentChannel').updateOne({}, { $set: { status: 'paused' } });
      const written: string[] = [];
      const restore = interceptWrites(mongoose, {
        before: ({ collection }) => {
          if (collection !== rows('ResponseScope').collectionName) written.push(collection);
        },
      });
      await expect(writers['a reply'].write()).rejects.toThrow('authority unavailable');
      restore();
      expect(written).toEqual([]);
    }));
});

describe('on a replica set', () => {
  useTopology('replica set');

  it('runs reply, vote, rating, retention, deletion, export, and cleanup flows on a replica set', () =>
    scoped(async () => {
      const [one, two] = [event('one', 1), event('two', 2)];
      await writers['a reply'].write();
      await storage.admitChannelFeedbackEvent(one);
      await storage.ensureChannelFeedback(ledger());
      expect(await storage.saveChannelFeedback(ledger(1, one), 0)).toBe(true);
      await storage.markChannelFeedbackEvent(one);

      await storage.admitChannelFeedbackEvent(two);
      expect(await storage.saveChannelFeedback(ledger(2, two), 1)).toBe(true);
      await storage.markChannelFeedbackEvent(two);
      expect(await receipts()).toEqual({ one: 'expires', two: 'kept' });

      const current = (await storage.getChannelFeedback(tenantId, 'ledger'))!;
      const now = Date.now();
      const claimed = await storage.claimChannelFeedbackExport(current, 'lease', now, now + 1000);
      expect(claimed).not.toBeNull();
      await storage.finishChannelFeedbackExport(claimed!, 'lease', true, now, now);

      const deadline = new Date(Date.now() + DAY);
      await createResponseRetention(mongoose)(owner, mapping.conversationId, deadline);
      for (const name of ['ChannelReply', 'ChannelFeedbackEvent', 'ChannelFeedback'])
        expect((await rows(name).findOne({}))?.expiredAt).toEqual(deadline);

      for (const deletion of Object.values(deletions)) {
        await prepare();
        for (const { write } of Object.values(writers)) await write();
        expect(await stored()).toBe(3);
        await deletion();
        await maintain();
        expect(await stored()).toBe(0);
      }
    }));
});
