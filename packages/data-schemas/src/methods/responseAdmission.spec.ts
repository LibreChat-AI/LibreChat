import mongoose from 'mongoose';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { ResponseReservation, ResponseStorage } from './response';
import type { DatabaseWrite } from './test-helpers';
import {
  closeResponseScopes,
  initializeResponseScopes,
  createResponseRetention,
  createResponseConversationReplacement,
  responseOwnerFilter,
  responseScopeKeys,
} from './responseScope';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createResponseScopeModel } from '~/models/responseScope';
import { createStoredResponseModel } from '~/models/response';
import { createResponseStorage } from './response';
import { interceptWrites } from './test-helpers';
import { createModels } from '~/models';

jest.setTimeout(60_000);

const DAY = 24 * 60 * 60 * 1000;
const owner = { userId: 'owner', tenantId: 'tenant-a' };
const conversationId = 'conversation-one';
const unavailable = { ok: false, code: 'response_unavailable' };
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId: owner.tenantId }, work);
const responses = () => createStoredResponseModel(mongoose).collection;
const scopes = () => createResponseScopeModel(mongoose).collection;
const reservation = (overrides: Partial<ResponseReservation> = {}): ResponseReservation => ({
  ...owner,
  conversationId,
  dispatch: true,
  responseId: 'resp_one',
  requestKey: 'request-one',
  fingerprint: 'same-request',
  agentId: 'agent-one',
  requestJSON: '{"input":"private"}',
  parentMessageId: 'root',
  ...overrides,
});
let storage: ResponseStorage;
const reserve = (overrides?: Partial<ResponseReservation>) =>
  storage.reserve(reservation(overrides));
const replace = () => createResponseConversationReplacement(mongoose)(owner, conversationId);
const retain = (expiredAt: Date) =>
  createResponseRetention(mongoose)(owner, conversationId, expiredAt);

/** Deletion as the account and chat owners run it: close first, then sweep the rows. */
const erase = async (what: 'owner' | 'conversation') => {
  await closeResponseScopes(mongoose, owner, what === 'owner' ? undefined : [conversationId]);
  await responses().deleteMany({ userId: owner.userId });
};

/** Ends the process right behind its `last` write. False when the work made fewer writes. */
async function stopAfter(last: number, work: () => Promise<unknown>): Promise<boolean> {
  let count = 0;
  const restore = interceptWrites(mongoose, {
    before: () => {
      if (count >= last) throw new Error('Server stopped');
    },
    after: () => {
      if (++count >= last) throw new Error('Server stopped');
    },
  });
  await work().catch(() => undefined);
  restore();
  return count >= last;
}

/** Runs `event` once, right before write number `index` of the work. */
async function beforeWrite<T>(
  index: number,
  event: () => Promise<unknown>,
  work: () => Promise<T>,
) {
  let count = 0;
  let ran = false;
  const restore = interceptWrites(mongoose, {
    before: async () => {
      if (ran || ++count !== index) return;
      ran = true;
      await event();
    },
  });
  const result = await work().finally(restore);
  return { result, ran };
}

const reset = async () => {
  await responses().deleteMany({});
  await scopes().deleteMany({});
};

/** How a server without this change admits a run: in one transaction. */
async function reserveInTransaction(): Promise<boolean> {
  const keys = responseScopeKeys(owner, conversationId);
  await initializeResponseScopes(mongoose, keys);
  return mongoose.connection.transaction(async (session) => {
    for (const _id of keys) {
      const open = await createResponseScopeModel(mongoose).updateOne(
        { _id, closed: false },
        { $inc: { revision: 1 } },
        { session },
      );
      if (open.matchedCount !== 1) return false;
    }
    const row = { ...reservation(), dispatch: undefined, status: 'queued' as const, revision: 0 };
    await createStoredResponseModel(mongoose).create([row], { session });
    return true;
  });
}

/** How a server without this change replaces a conversation id. */
async function replaceInTransaction(): Promise<boolean> {
  const _id = responseScopeKeys(owner, conversationId)[1];
  await initializeResponseScopes(mongoose, [_id]);
  const model = createResponseScopeModel(mongoose);
  return mongoose.connection.transaction(async (session) => {
    await model.updateOne({ _id }, { $inc: { revision: 1 } }, { session });
    const rows = { ...responseOwnerFilter(owner), conversationId };
    if (await createStoredResponseModel(mongoose).exists(rows).session(session)) return false;
    await model.updateOne({ _id }, { $set: { closed: true } }, { session });
    return true;
  });
}

const topologies = {
  standalone: async () => {
    const server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    return { uri: server.getUri(), stop: () => server.stop() };
  },
  'replica set': async () => {
    const server = await MongoMemoryReplSet.create({
      replSet: { count: 1 },
      instanceOpts: [{ args: ['--nounixsocket'] }],
    });
    return { uri: server.getUri(), stop: () => server.stop() };
  },
};

describe.each(['standalone', 'replica set'] as const)('on a %s', (topology) => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies[topology]();
    stop = server.stop;
    await mongoose.connect(server.uri, { autoIndex: false });
    createModels(mongoose);
    await createStoredResponseModel(mongoose).createIndexes();
    storage = createResponseStorage(mongoose);
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });
  beforeEach(reset);

  it('really is the topology the suite names', async () => {
    const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
    expect(Boolean(hello?.setName)).toBe(topology === 'replica set');
  });

  it('starts one run for parallel requests with the same key', () =>
    scoped(async () => {
      for (let round = 0; round < 10; round++) {
        const results = await Promise.all(
          Array.from({ length: 8 }, (_, index) =>
            reserve({ responseId: `resp_${index}`, conversationId: `conversation-${index}` }),
          ),
        );
        expect(results.filter((result) => result.ok && !result.replayed)).toHaveLength(1);
        const ids = results.map((result) => (result.ok ? result.record.responseId : result.code));
        expect(new Set(ids).size).toBe(1);
        expect(await responses().countDocuments({})).toBe(1);
        await reset();
      }
    }));

  it('refuses another request with a key that is in use, also in parallel', () =>
    scoped(async () => {
      const results = await Promise.all(
        ['a', 'b'].map((fingerprint) =>
          reserve({ fingerprint, responseId: `resp_${fingerprint}` }),
        ),
      );
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results).toContainEqual({ ok: false, code: 'idempotency_conflict' });
      expect(await reserve({ fingerprint: 'c' })).toEqual({
        ok: false,
        code: 'idempotency_conflict',
      });
      expect(await responses().countDocuments({})).toBe(1);
    }));

  it('continues with the same run when a request is repeated after any single write', () =>
    scoped(async () => {
      const expiredAt = new Date(Date.now() + DAY);
      let last = 1;
      for (; ; last++) {
        const stopped = await stopAfter(last, () => reserve({ expiredAt }));
        const stored = await responses().findOne({});
        const repeated = await reserve({ expiredAt, responseId: 'resp_two' });
        expect(repeated).toMatchObject({
          ok: true,
          replayed: stored != null,
          record: { responseId: stored?.responseId ?? 'resp_two', expiredAt },
        });
        expect(await responses().countDocuments({})).toBe(1);
        expect(await storage.confirmReservation(owner, 'resp_one')).toBe(true);
        await reset();
        if (!stopped) break;
      }
      expect(last).toBeGreaterThan(3);
    }));

  describe.each(['owner', 'conversation'] as const)('when the %s is deleted', (what) => {
    it('accepts nothing afterwards', () =>
      scoped(async () => {
        await erase(what);
        expect(await reserve()).toEqual(unavailable);
        expect(await responses().countDocuments({})).toBe(0);
      }));

    it('leaves no row, whichever write the deletion comes before', () =>
      scoped(async () => {
        let index = 1;
        for (; ; index++) {
          const { result, ran } = await beforeWrite(
            index,
            () => erase(what),
            () => reserve(),
          );
          if (ran) expect(result).toEqual(unavailable);
          else await erase(what);
          expect(await responses().countDocuments({})).toBe(0);
          await reset();
          if (!ran) break;
        }
        expect(index).toBeGreaterThan(3);
      }));

    it('removes the row of a server that stopped before it could check', () =>
      scoped(async () => {
        const insert = createStoredResponseModel(mongoose).collection.collectionName;
        let stopped = false;
        const restore = interceptWrites(mongoose, {
          before: async ({ name, collection }: DatabaseWrite) => {
            if (stopped) throw new Error('Server stopped');
            if (name === 'insertOne' && collection === insert) await erase(what);
          },
          after: ({ name, collection }) => {
            stopped ||= name === 'insertOne' && collection === insert;
          },
        });
        await expect(reserve()).rejects.toThrow('Server stopped');
        restore();
        expect(await responses().countDocuments({})).toBe(1);
        expect(await storage.read(owner, 'resp_one')).toBeNull();
        expect(await storage.confirmReservation(owner, 'resp_one')).toBe(false);
        expect(await responses().countDocuments({})).toBe(0);
      }));

    it('keeps the row of a run that a worker has received, for its cleanup', () =>
      scoped(async () => {
        await reserve();
        await storage.attachDelivery(owner, 'resp_one', 'delivery');
        await closeResponseScopes(mongoose, owner, what === 'owner' ? undefined : [conversationId]);
        expect(await storage.confirmReservation(owner, 'resp_one')).toBe(true);
        expect(await responses().countDocuments({})).toBe(1);
      }));
  });

  it('keeps the earlier of two deadlines, whichever write the other comes before', () =>
    scoped(async () => {
      const late = new Date(Date.now() + 2 * DAY);
      const early = new Date(Date.now() + DAY);
      for (const [own, other] of [
        [late, early],
        [early, late],
        [undefined, early],
      ])
        for (let index = 1; ; index++) {
          const { ran } = await beforeWrite(
            index,
            () => retain(other ?? early),
            () => reserve({ expiredAt: own }),
          );
          if (!ran) await retain(other ?? early);
          expect((await storage.read(owner, 'resp_one'))?.expiredAt).toEqual(early);
          const scope = await createResponseScopeModel(mongoose)
            .findById(responseScopeKeys(owner, conversationId)[1])
            .lean();
          expect(scope?.expiredAt).toEqual(early);
          await reset();
          if (!ran) break;
        }
    }));

  it('aligns the deadline of a run whose server stopped before it could', () =>
    scoped(async () => {
      const early = new Date(Date.now() + DAY);
      await retain(early);
      await stopAfter(2, () => reserve());
      expect(await responses().findOne({})).not.toHaveProperty('expiredAt');
      expect(await storage.confirmReservation(owner, 'resp_one')).toBe(true);
      expect((await responses().findOne({}))?.expiredAt).toEqual(early);
    }));

  it.each(['a new request', 'a repeated request', 'the chat'] as const)(
    'leaves no response behind its deadline after a stop, when %s shortens it',
    (source) =>
      scoped(async () => {
        const early = new Date(Date.now() + DAY);
        const work = {
          'a new request': () =>
            reserve({ responseId: 'resp_two', requestKey: 'request-two', expiredAt: early }),
          'a repeated request': () => reserve({ expiredAt: early }),
          'the chat': () => retain(early),
        }[source];
        let stopped = true;
        for (let last = 1; stopped; last++) {
          await reset();
          await reserve();
          await storage.attachDelivery(owner, 'resp_one', 'delivery');
          await storage.settleDispatch(owner, 'resp_one', { kind: 'create', id: 'resp_one' });
          stopped = await stopAfter(last, work);
          const scope = await createResponseScopeModel(mongoose)
            .findById(responseScopeKeys(owner, conversationId)[1])
            .lean();
          const older = await responses().findOne({ responseId: 'resp_one' });
          if (scope?.expiredAt) expect(older?.expiredAt).toEqual(early);
          if (!stopped) expect(scope?.expiredAt).toEqual(early);
        }
      }),
  );

  it.each([
    ['a repeated request', 'no deadline'],
    ['a repeated request', 'a later deadline'],
    ['the chat', 'no deadline'],
    ['the chat', 'a later deadline'],
  ] as const)(
    'can always clean up a run whose response expired after a stop, when %s shortens %s',
    (who, before) =>
      scoped(async () => {
        const later = before === 'a later deadline' ? new Date(Date.now() + DAY) : undefined;
        const past = new Date(Date.now() - 1000);
        for (let last = 1, stopped = true; stopped; last++) {
          await reset();
          await reserve({ expiredAt: later });
          const retained = await storage.readCleanupIdentity(owner, 'resp_one');
          if (!retained) throw new Error('Expected a stored response');
          stopped = await stopAfter(last, () =>
            who === 'the chat' ? retain(past) : reserve({ expiredAt: past }),
          );
          // What the database does with an expired row on its own.
          const expired = await responses().deleteMany({ expiredAt: { $lte: new Date() } });
          const identity = await storage.readCleanupIdentity(owner, 'resp_one', retained);
          if (expired.deletedCount) {
            expect(identity).toMatchObject({ retirement: 'expired', expiredAt: past });
          } else {
            expect(identity).toMatchObject({ retirement: undefined, expiredAt: later });
            expect((await storage.read(owner, 'resp_one'))?.responseId).toBe('resp_one');
          }
        }
      }),
  );

  it('shortens every response when another one is admitted meanwhile and the server stops', () =>
    scoped(async () => {
      const early = new Date(Date.now() + DAY);
      for (let index = 1, ran = true; ran; index++) {
        await reset();
        await reserve();
        let count = 0;
        ran = false;
        const restore = interceptWrites(mongoose, {
          before: async () => {
            if (ran || ++count !== index) return;
            ran = true;
            await reserve({ responseId: 'resp_two', requestKey: 'request-two' });
          },
          after: ({ collection, args }) => {
            if (
              ran &&
              collection === scopes().collectionName &&
              JSON.stringify(args).includes('$min')
            )
              throw new Error('Server stopped');
          },
        });
        await retain(early).catch(() => undefined);
        restore();
        const scope = await scopes().findOne({ expiredAt: early });
        if (scope) expect(await responses().countDocuments({ expiredAt: { $ne: early } })).toBe(0);
      }
    }));

  it('offers a run to older servers only after it was admitted', () =>
    scoped(async () => {
      // What a server without the `reserved` state looks for, and starts without asking again.
      const offered = () => responses().countDocuments({ 'dispatchOutbox.state': 'pending' });
      const seen: number[] = [];
      const restore = interceptWrites(mongoose, {
        after: async () => {
          seen.push(await offered());
        },
      });
      await reserve().finally(restore);
      expect(seen.length).toBeGreaterThan(2);
      expect(new Set(seen)).toEqual(new Set([0]));
      const pending = () => storage.listPendingDispatches(undefined, 10, false);
      const listed = { responses: [{ ...owner, responseId: 'resp_one' }] };
      expect(await runAsSystem(pending)).toEqual(listed);
      await storage.attachDelivery(owner, 'resp_one', 'delivery');
      expect(await offered()).toBe(1);
      expect(await runAsSystem(pending)).toEqual(listed);
      const token = { kind: 'create' as const, id: 'resp_one' };
      expect(await storage.settleDispatch(owner, 'resp_one', token)).toBe(true);
      await storage.attachDelivery(owner, 'resp_one', 'delivery');
      expect((await responses().findOne({}))?.dispatchOutbox.state).toBe('settled');
    }));

  it('admits a run or replaces the conversation id, never both', () =>
    scoped(async () => {
      const outcomes = new Set<string>();
      for (const [first, second] of [
        [reserve, replace],
        [replace, reserve],
      ])
        for (let index = 1; ; index++) {
          let other: unknown;
          const { result, ran } = await beforeWrite<unknown>(
            index,
            async () => {
              other = await second();
            },
            first,
          );
          other ??= await second();
          const admitted = (first === reserve ? result : other) as { ok: boolean };
          const replaced = first === replace ? result : other;
          expect(admitted.ok).toBe(!replaced);
          expect(await responses().countDocuments({})).toBe(admitted.ok ? 1 : 0);
          outcomes.add(admitted.ok ? 'admitted' : 'replaced');
          await reset();
          if (!ran) break;
        }
      expect(outcomes).toEqual(new Set(['admitted', 'replaced']));
    }));

  if (topology === 'standalone') return;

  describe('beside a server that still uses transactions', () => {
    it('admits a run or replaces the conversation id, never both', () =>
      scoped(async () => {
        for (let index = 1; ; index++) {
          let replaced: boolean | undefined;
          const { result, ran } = await beforeWrite(
            index,
            async () => {
              replaced = await replaceInTransaction();
            },
            reserve,
          );
          replaced ??= await replaceInTransaction();
          expect(result.ok).toBe(!replaced);
          await reset();
          if (!ran) break;
        }
        for (let index = 1; ; index++) {
          let admitted: boolean | undefined;
          const { result, ran } = await beforeWrite(
            index,
            async () => {
              admitted = await reserveInTransaction();
            },
            replace,
          );
          admitted ??= await reserveInTransaction();
          expect(admitted).toBe(!result);
          await reset();
          if (!ran) break;
        }
      }));

    it('starts one run for the same key', () =>
      scoped(async () => {
        for (let round = 0; round < 10; round++) {
          const [own] = await Promise.allSettled([reserve(), reserveInTransaction()]);
          expect(own).toMatchObject({ status: 'fulfilled', value: { ok: true } });
          expect(await responses().countDocuments({})).toBe(1);
          await reset();
        }
      }));
  });
});
