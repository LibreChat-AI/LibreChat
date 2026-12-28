import mongoose from 'mongoose';
import type { ChannelRunEnrollment, ChannelRunStorage } from './channelRun';
import type { ChannelRunRecord } from '~/models/channelRun';
import { closeResponseScopes, initializeResponseScopes, responseScopeKeys } from './responseScope';
import { ChannelRunConflict, activeStates, laneKey, stopScopeKey } from './channelProtocol';
import { createChannelRunModel, createChannelLaneModel } from '~/models/channelRun';
import { interceptWrites, snapshotCollections, topologies } from './test-helpers';
import { closeChannelScope, initializeChannelScope } from './channelScope';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { eraseChannelPersistenceForUser } from './channelErasure';
import { createStoredResponseModel } from '~/models/response';
import { createChannelRunStorage } from './channelRun';
import { createModels } from '~/models';

jest.setTimeout(120_000);

const LEASE = 1000;
const tenantId = 'queue-tenant';
const channelId = 'channel';
const users = { ann: 'a'.repeat(24), ben: 'b'.repeat(24), creator: 'c'.repeat(24) };
type Person = 'ann' | 'ben';
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const runs = () => createChannelRunModel(mongoose).collection;
const lanes = () => createChannelLaneModel(mongoose).collection;
const threads = () => mongoose.models.SlackThreadRoute.collection;
const fence = ({ runId, leaseOwner = '', leaseEpoch }: ChannelRunRecord) => ({
  runId,
  owner: leaseOwner,
  epoch: leaseEpoch,
});
const event = (eventId: string, actorId: Person = 'ann'): ChannelRunEnrollment => ({
  tenantId,
  channelId,
  agentId: 'agent',
  workspaceId: 'workspace',
  principal: {
    userId: users[actorId],
    channelRevision: 'v1',
    linkId: `link-${actorId}`,
    linkRevision: '1',
  },
  admission: {
    eventId,
    externalChannelId: 'C1',
    externalThreadKey: 'C1:1',
    externalMessageKey: `C1:${eventId}`,
    actor: { teamId: 'T1', appId: 'A1', externalUserId: actorId },
    input: 'hello',
  },
});
const scope = (actorId?: Person) => event('any', actorId);

let storage: ChannelRunStorage;
/** Advanced by hand, so that a lease ends only when a test says so. */
let clock: number;
/** Every reply that reached Slack, by run. */
let posts: string[];
const admit = (input: ChannelRunEnrollment) => storage.admit(input, clock);
const claim = (worker = 'worker') => storage.claim(tenantId, channelId, worker, clock, LEASE);
const read = async (runId: string) => (await storage.read(tenantId, channelId, runId))!;

/** Does for a claimed run what the worker would do, from wherever an earlier worker stopped. */
async function work(claimed: ChannelRunRecord): Promise<void> {
  const held = fence(claimed);
  let run = claimed;
  if (!run.execution) run = await storage.prepareExecution(tenantId, held, clock);
  const responseId = `response-${run.runId}`;
  if (!run.execution?.responseId) {
    const row = {
      tenantId,
      userId: run.principal.userId,
      responseId,
      requestKey: `channel:${run.runId}`,
      fingerprint: 'request',
      agentId: run.agentId,
      requestJSON: JSON.stringify({
        model: run.agentId,
        input: run.admission.input,
        background: true,
        ...(run.execution?.parentMessageId.startsWith('response-')
          ? { previous_response_id: run.execution.parentMessageId }
          : {}),
      }),
      conversationId: run.execution?.conversationId,
      parentMessageId: run.execution?.parentMessageId,
      status: 'completed',
      revision: 0,
    };
    await createStoredResponseModel(mongoose).collection.replaceOne({ responseId }, row, {
      upsert: true,
    });
    await mongoose.models.Message.updateOne(
      { messageId: responseId, user: run.principal.userId },
      { $set: { conversationId: run.execution?.conversationId, text: 'answer' } },
      { upsert: true },
    );
    run = await storage.bindResponse(tenantId, held, responseId, clock);
  }
  if (!run.snapshot)
    run = await storage.saveSnapshot(
      tenantId,
      held,
      { status: 'completed', text: 'answer', responseId, elapsedMs: 1 },
      clock,
    );
  const part = { operationId: 'message', kind: 'message' as const, required: true, text: 'answer' };
  if (!run.plan)
    run = await storage.savePlan(
      tenantId,
      held,
      { revision: 'plan', rendererVersion: 'test', parts: [part] },
      clock,
    );
  const proof = { operationId: 'message', attempts: 1, externalMessageKey: `sent-${run.runId}` };
  const { outcome } = run.receipts[0];
  if (outcome === 'planned') {
    await storage.beginDelivery(tenantId, held, 'message', clock);
    posts.push(run.runId);
    await storage.settleDelivery(tenantId, held, { ...proof, outcome: 'confirmed' }, clock);
  } else if (outcome === 'unknown') {
    await expect(storage.beginDelivery(tenantId, held, 'message', clock)).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    await storage.reconcileDelivery(tenantId, held, { ...proof, outcome: 'confirmed' }, clock);
  }
  await storage.commitDelivery(tenantId, held, clock);
}

/** Works until nothing is left, as servers do that come back after the leases have ended. */
async function drain(): Promise<string[]> {
  const order: string[] = [];
  for (let misses = 0; misses < 2; ) {
    clock += 2 * LEASE;
    const run = await claim();
    if (!run) {
      misses++;
      continue;
    }
    await work(run);
    order.push(run.admission.eventId);
  }
  return order;
}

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
  await work().catch((error: Error) => {
    if (error.message !== 'Server stopped') throw error;
  });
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

/** Runs `event` right before write `index` of the work, and stops the server `last` writes later. */
async function overtakenBy<T>(
  index: number,
  last: number,
  event: () => Promise<unknown>,
  work: () => Promise<T>,
) {
  let count = 0;
  let done = 0;
  let phase: 'before' | 'during' | 'after' = 'before';
  const halt = () => {
    if (phase === 'after' && done >= last) throw new Error('Server stopped');
  };
  const restore = interceptWrites(mongoose, {
    before: async () => {
      halt();
      if (phase !== 'before' || ++count !== index) return;
      phase = 'during';
      await event();
      phase = 'after';
    },
    after: () => {
      if (phase === 'after') done++;
      halt();
    },
  });
  const outcome = await work().finally(restore);
  return { ran: count >= index, stopped: done >= last, outcome };
}

/** The account deletion as it runs in production: closed first, then swept. */
const eraseAccount = async (userId = users.ann) => {
  const owner = { userId, tenantId };
  await closeResponseScopes(mongoose, owner);
  await eraseChannelPersistenceForUser(mongoose, owner);
};
/** Everything that still names the account. */
const traces = async (userId = users.ann) => ({
  runs: await runs().countDocuments({ 'principal.userId': userId }),
  lanes: await lanes().countDocuments({ userId }),
  threads: await threads().countDocuments({ userId }),
});
const noTraces = { runs: 0, lanes: 0, threads: 0 };

/** One pass of the maintenance job over runs and rows that lost their account. */
async function maintain(): Promise<void> {
  clock += 2 * LEASE;
  const { runs: pending } = await runAsSystem(() => storage.listPendingMetadata(undefined, 100));
  for (const { runId } of pending) {
    const lost = await storage.claimAuthorityLost(await read(runId), 'cleanup', clock, LEASE);
    if (lost) await storage.finishAuthorityLost(tenantId, fence(lost), clock);
  }
  await runAsSystem(() => storage.eraseLateRows(100));
}

const mutableCollections = [
  'ChannelRun',
  'ChannelLane',
  'SlackThreadRoute',
  'AgentChannel',
  'ChannelIdentity',
  'ChannelScope',
  'ResponseScope',
  'StoredResponse',
  'SlackWorkspace',
  'Message',
] as const;

let resetPrepared: () => Promise<void>;
const capture = async () => {
  const restore = await snapshotCollections(mongoose, mutableCollections);
  const savedClock = clock;
  return async () => {
    clock = savedClock;
    posts = [];
    await restore();
  };
};
const reset = () => resetPrepared();

async function seedInitial(): Promise<void> {
  clock = 1_000_000;
  posts = [];
  const workspaces = createSlackWorkspaceModel(mongoose);
  await Promise.all(
    mutableCollections.map((name) => mongoose.models[name].collection.deleteMany({})),
  );
  await Promise.all([
    mongoose.models.AgentChannel.create({
      tenantId,
      channelId,
      agentId: 'agent',
      createdBy: users.creator,
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'v1',
      workspaceId: 'workspace',
    }),
    workspaces.create({
      teamId: 'T1',
      appId: 'A1',
      tenantId,
      workspaceId: 'workspace',
      teamName: 'Team',
      botUserId: 'B1',
      status: 'active',
      revision: '1',
      scopes: ['chat:write'],
      installOrder: 1,
    }),
    ...(['ann', 'ben'] as const).map((name) =>
      mongoose.models.ChannelIdentity.create({
        tenantId,
        linkId: `link-${name}`,
        revision: '1',
        state: 'active',
        userId: users[name],
        ticketHash: `ticket-${name}`,
        ticketExpiresAtMs: 1e12,
        expiresAtMs: 1e12,
        identity: {
          tenantId,
          channelId,
          channelRevision: 'v1',
          teamId: 'T1',
          externalUserId: name,
          agentId: 'agent',
        },
      }),
    ),
    initializeResponseScopes(
      mongoose,
      responseScopeKeys({ userId: users.creator, tenantId }, '').slice(0, 1),
    ),
  ]);
}

/** What can end the authority of a run, and how it is stored. */
const endings = {
  'the workspace is disconnected': () =>
    createSlackWorkspaceModel(mongoose).updateOne(
      { workspaceId: 'workspace' },
      { $set: { status: 'disconnected' } },
    ),
  'the person is unlinked': () =>
    mongoose.models.ChannelIdentity.updateOne(
      { linkId: 'link-ann' },
      { $set: { state: 'revoked' } },
    ),
  'the channel is deleted': () => closeChannelScope(mongoose, tenantId, channelId),
  'the channel changes': () =>
    mongoose.models.AgentChannel.updateOne({ channelId }, { $set: { revision: 'v2' } }),
  'the creator is deleted': () =>
    closeResponseScopes(mongoose, { userId: users.creator, tenantId }),
};

/** How a server without this change admits and claims: in one transaction each. */
async function admitInTransaction(input: ChannelRunEnrollment): Promise<void> {
  const accounts = [input.principal.userId, users.creator].map(
    (userId) => responseScopeKeys({ userId, tenantId }, '')[0],
  );
  await initializeResponseScopes(mongoose, accounts);
  await initializeChannelScope(mongoose, tenantId, channelId);
  await mongoose.connection.transaction(async (session) => {
    const bump = [{ closed: false }, { $inc: { revision: 1 } }, { session }] as const;
    const channel = await mongoose.models.ChannelScope.updateOne(...bump);
    const owners = await mongoose.models.ResponseScope.updateMany(
      { _id: { $in: accounts }, ...bump[0] },
      bump[1],
      bump[2],
    );
    if (!channel.matchedCount || owners.matchedCount !== accounts.length)
      throw new Error('Refused');
    const laneId = laneKey(input);
    const lane = await mongoose.models.ChannelLane.findOneAndUpdate(
      { tenantId, laneId },
      { $inc: { nextSequence: 1 }, $setOnInsert: { channelId, userId: input.principal.userId } },
      { upsert: true, returnDocument: 'after', session },
    );
    const row = {
      ...input,
      runId: `old-${input.admission.eventId}`,
      laneId,
      payloadHash: 'old',
      sequence: lane.nextSequence,
      receivedAt: clock,
      state: 'queued',
    };
    await mongoose.models.ChannelRun.create([row], { session });
  });
}

async function claimInTransaction(): Promise<ChannelRunRecord | null> {
  const model = createChannelRunModel(mongoose);
  const laneModel = createChannelLaneModel(mongoose);
  return mongoose.connection.transaction(async (session) => {
    const expired = { tenantId, state: { $in: activeStates }, leaseExpiresAt: { $lte: clock } };
    for (const run of await model.find(expired).sort({ sequence: 1 }).session(session).lean()) {
      const { runId, laneId, sequence, leaseEpoch } = run;
      const lane = await laneModel.findOne({ tenantId, laneId }).session(session).lean();
      const earlier = {
        tenantId,
        laneId,
        sequence: { $lt: sequence },
        state: { $in: activeStates },
      };
      if (!lane || (lane.activeRunId && lane.activeRunId !== runId)) continue;
      if (await model.exists(earlier).session(session)) continue;
      await laneModel.updateOne(
        { tenantId, laneId },
        { $set: { activeRunId: runId } },
        { session },
      );
      return model
        .findOneAndUpdate(
          { tenantId, runId, leaseEpoch },
          { $set: { leaseOwner: 'old', leaseExpiresAt: clock + LEASE }, $inc: { leaseEpoch: 1 } },
          { returnDocument: 'after', session },
        )
        .lean();
    }
    return null;
  });
}

describe.each(['standalone', 'replica set'] as const)('on a %s', (topology) => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies[topology]();
    stop = server.stop;
    await mongoose.connect(server.uri, { autoIndex: false });
    createModels(mongoose);
    storage = createChannelRunStorage(mongoose);
    await scoped(seedInitial);
    resetPrepared = await capture();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });
  beforeEach(() => scoped(reset));

  it('really is the topology the suite names', async () => {
    const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
    expect(Boolean(hello?.setName)).toBe(topology === 'replica set');
  });

  it('accepts one event once, however often Slack sends it', () =>
    scoped(async () => {
      for (let round = 0; round < 15; round++) {
        await reset();
        const results = await Promise.all(Array.from({ length: 6 }, () => admit(event('one'))));
        expect(results.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
        expect(new Set(results.map(({ run }) => run.runId)).size).toBe(1);
        expect(await runs().countDocuments()).toBe(1);
      }
    }));

  it('works on one run per thread at a time and in order, with many servers', () =>
    scoped(async () => {
      for (let round = 0; round < 5; round++) {
        await reset();
        const names = ['ann', 'ben'] as const;
        const events = names.flatMap((name) =>
          Array.from({ length: 5 }, (_, i) => event(`${name}-${i}`, name)),
        );
        await Promise.all(events.map(admit));
        const started: ChannelRunRecord[] = [];
        const working = new Set<string>();
        const server = async (id: number) => {
          for (let misses = 0; misses < 10; ) {
            const run = await claim(`worker-${id}`);
            if (!run) {
              misses++;
              continue;
            }
            expect(working.has(run.laneId)).toBe(false);
            working.add(run.laneId);
            started.push(run);
            await work(run);
            working.delete(run.laneId);
          }
        };
        // The lane is free again before `commitDelivery` returns, so the set is cleared there.
        const release = interceptWrites(mongoose, {
          before: ({ collection, args: [filter] }) => {
            if (collection !== 'channellanes') return;
            const { laneId, activeRunId } = Object(filter);
            if (activeRunId) working.delete(laneId);
          },
        });
        await Promise.all([1, 2, 3, 4, 5].map(server)).finally(release);
        await drain();
        expect(posts).toHaveLength(events.length);
        expect(new Set(posts).size).toBe(events.length);
        for (const name of names) {
          const order = started
            .filter((run) => run.principal.userId === users[name])
            .map(({ sequence }) => sequence);
          expect(order).toEqual([...order].sort((a, b) => a - b));
        }
      }
    }));

  it('never lets a message overtake one that Slack already has confirmed', () =>
    scoped(async () => {
      await admit(event('first'));
      const restore = await capture();
      for (let index = 1, ran = true; ran; index++) {
        if (index > 1) await restore();
        const claimed: ChannelRunRecord[] = [];
        const tryClaim = async () => {
          const run = await claim();
          if (run) claimed.push(run);
        };
        // A worker looks for work at every moment of the second admission.
        ({ ran } = await beforeWrite(index, tryClaim, () => admit(event('second'))));
        await tryClaim();
        expect(claimed.map((run) => run.admission.eventId)).toEqual(['first']);
        await work(claimed[0]);
        expect(await drain()).toEqual(['second']);
      }
    }));

  it('finishes a started run before a message with a lower number that is stored late', () =>
    scoped(async () => {
      let overlapping: ChannelRunRecord | null = null;
      const overlap = async () => {
        await admit(event('fast'));
        overlapping = await claim();
        await storage.prepareExecution(tenantId, fence(overlapping!), clock);
      };
      let inserts = 0;
      const restore = interceptWrites(mongoose, {
        before: async ({ name, collection }) => {
          if (name === 'insertOne' && collection === 'channelruns' && ++inserts === 1)
            await overlap();
        },
      });
      await admit(event('slow')).finally(restore);
      expect(overlapping).toMatchObject({ admission: { eventId: 'fast' } });
      const [slow, fast] = await Promise.all(
        ['slow', 'fast'].map((id) => runs().findOne({ 'admission.eventId': id })),
      );
      expect(slow?.sequence).toBeLessThan(fast?.sequence);
      await admit(event('third'));
      // The server that worked on the fast one is gone, so the thread has to recover by itself.
      expect(await drain()).toEqual(['fast', 'slow', 'third']);
    }));

  it('never lets a stopped run and a late message with a lower number wait for each other', () =>
    scoped(async () => {
      let stopped = true;
      for (let last = 1; stopped; last++) {
        await reset();
        let inserts = 0;
        const restore = interceptWrites(mongoose, {
          before: async ({ name, collection }) => {
            if (name !== 'insertOne' || collection !== 'channelruns' || ++inserts !== 1) return;
            await admit(event('fast'));
            stopped = await stopAfter(last, async () => work((await claim())!));
          },
        });
        await admit(event('slow')).finally(restore);
        const fast = await runs().findOne({ 'admission.eventId': 'fast' });
        const unfinished = fast?.execution != null && fast.state !== 'delivered';
        const order = await drain();
        // What has started goes on first, so that the late one continues from its answer.
        if (unfinished) expect(order).toEqual(['fast', 'slow']);
        const rows = await runs().find().sort({ sequence: 1 }).toArray();
        expect(rows.map(({ admission, state }) => [admission.eventId, state])).toEqual([
          ['slow', 'delivered'],
          ['fast', 'delivered'],
        ]);
        expect(new Set(posts).size).toBe(posts.length);
      }
    }));

  it('finishes every message after a stop behind any write, and posts no reply twice', () =>
    scoped(async () => {
      let stopped = true;
      let stops = 0;
      for (; stopped; stops++) {
        await reset();
        stopped = await stopAfter(stops + 1, async () => {
          await admit(event('first'));
          await work((await claim())!);
        });
        // Slack repeats what nobody confirmed; the next message comes in meanwhile.
        const again = await admit(event('first'));
        await admit(event('second'));
        const order = await drain();
        expect(order.filter((id) => id === 'second')).toEqual(['second']);
        expect(order[order.length - 1]).toBe('second');
        const rows = await runs().find().sort({ sequence: 1 }).toArray();
        expect(rows.map(({ state }) => state)).toEqual(['delivered', 'delivered']);
        expect(rows[0].runId).toBe(again.run.runId);
        expect(posts.filter((id) => id === rows[0].runId).length).toBeLessThanOrEqual(1);
        expect(posts.filter((id) => id === rows[1].runId)).toHaveLength(1);
        // The second answer continues from the first one, and the thread is free again.
        expect(rows[1].execution.parentMessageId).toBe(rows[0].execution.responseId);
        const lane = await lanes().findOne();
        expect(lane).toMatchObject({ responseId: rows[1].execution.responseId });
        expect(lane).not.toHaveProperty('activeRunId');
      }
      expect(stops).toBeGreaterThan(12);
    }));

  it('frees a thread that a server had taken for a run that just ended', () =>
    scoped(async () => {
      const { run } = await admit(event('first'));
      await work((await claim())!);
      await lanes().updateOne({}, { $set: { activeRunId: run.runId } });
      await admit(event('second'));
      expect(await drain()).toEqual(['second']);
    }));

  it('gives the thread to one run when a lower number is stored during a claim', () =>
    scoped(async () => {
      const { run } = await admit(event('slow'));
      await admit(event('fast'));
      const slow = await runs().findOneAndDelete({ runId: run.runId });
      const restore = await capture();
      for (let index = 1, ran = true; ran; index++) {
        if (index > 1) await restore();
        const overlap = async () => {
          await runs().insertOne({ ...slow! });
          const other = await claim('other');
          if (other) await storage.prepareExecution(tenantId, fence(other), clock);
        };
        ({ ran } = await beforeWrite(index, overlap, () => claim()));
        expect(await runs().countDocuments({ leaseExpiresAt: { $gt: clock } })).toBe(1);
      }
    }));

  it('frees the thread at once when a claim loses to a run that has ended', () =>
    scoped(async () => {
      await admit(event('only'));
      const restore = await capture();
      for (let index = 1, ran = true; ran; index++) {
        if (index > 1) await restore();
        const finish = async () => work((await claim('other'))!);
        let result: ChannelRunRecord | null = null;
        ({ ran, result } = await beforeWrite(index, finish, () => claim()));
        if (ran && !result) expect((await lanes().findOne({}))?.activeRunId ?? null).toBeNull();
      }
    }));

  it('lets only one of two claims win while the run ends in between', () =>
    scoped(async () => {
      await admit(event('first'));
      await admit(event('second'));
      const restore = await capture();
      for (let index = 1, ran = true; ran; index++) {
        if (index > 1) await restore();
        const finish = async () => {
          const run = await claim('other');
          if (run) await work(run);
        };
        let result: ChannelRunRecord | null;
        ({ ran, result } = await beforeWrite(index, finish, () => claim()));
        if (result) await work(result);
        await drain();
        expect(posts).toHaveLength(2);
        expect(await runs().countDocuments({ state: 'delivered' })).toBe(2);
      }
    }));

  describe('one step of a run', () => {
    const part = (operationId: string) => ({
      operationId,
      kind: 'message' as const,
      required: true,
      text: operationId,
    });
    /** A run that is ready to send the given parts. */
    async function ready(...parts: string[]): Promise<ChannelRunRecord> {
      await admit(event('one'));
      const run = (await claim())!;
      const held = fence(run);
      await storage.prepareExecution(tenantId, held, clock);
      await storage.saveSnapshot(
        tenantId,
        held,
        { status: 'failed', text: '', elapsedMs: 1 },
        clock,
      );
      return storage.savePlan(
        tenantId,
        held,
        { revision: 'plan', rendererVersion: 'test', parts: parts.map(part) },
        clock,
      );
    }

    it('starts a delivery once when requests for it come in together', () =>
      scoped(async () => {
        const held = fence(await ready('message'));
        const restore = await capture();
        for (let round = 0; round < 10; round++) {
          if (round > 0) await restore();
          const results = await Promise.allSettled(
            Array.from({ length: 6 }, () =>
              storage.beginDelivery(tenantId, held, 'message', clock),
            ),
          );
          expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
          const { receipts } = await read(held.runId);
          expect(receipts).toMatchObject([{ outcome: 'inflight', attempts: 1 }]);
        }
      }));

    it('keeps both changes when two steps or a cancellation meet', () =>
      scoped(async () => {
        const confirmed = (externalMessageKey: string) => ({
          operationId: 'message',
          attempts: 1,
          outcome: 'confirmed' as const,
          externalMessageKey,
        });
        await admit(event('one'));
        const run = (await claim())!;
        const initialHeld = fence(run);
        await storage.planProgress(
          tenantId,
          initialHeld,
          { revision: 1, rendererVersion: 'test', text: 'Working' },
          clock,
        );
        const restore = await capture();
        for (let round = 0; round < 10; round++) {
          if (round > 0) await restore();
          await Promise.all([
            storage.beginProgress(tenantId, initialHeld, 1, clock),
            storage.prepareExecution(tenantId, initialHeld, clock),
            storage.requestCancel(scope(), run.runId),
          ]);
          expect(await read(run.runId)).toMatchObject({
            state: 'executing',
            cancellationRequested: true,
            progress: { outcome: 'inflight', attempts: 1 },
          });
        }
        await reset();
        const held = fence(await ready('message'));
        await storage.beginDelivery(tenantId, held, 'message', clock);
        // The same acknowledgement twice is fine; a second one with another message is not.
        const [first, repeated, other] = await Promise.allSettled([
          storage.settleDelivery(tenantId, held, confirmed('a'), clock),
          storage.settleDelivery(tenantId, held, confirmed('a'), clock),
          storage.settleDelivery(tenantId, held, confirmed('b'), clock + 1),
        ]);
        const { externalMessageKey } = (await read(held.runId)).receipts[0];
        expect(first.status).toBe(repeated.status);
        expect(other.status).not.toBe(first.status);
        expect(externalMessageKey).toBe(first.status === 'fulfilled' ? 'a' : 'b');
      }));

    it('ends a run once when its commit is repeated during any write of the first one', () =>
      scoped(async () => {
        const run = await ready('message');
        const held = fence(run);
        await storage.beginDelivery(tenantId, held, 'message', clock);
        const proof = { operationId: 'message', attempts: 1, externalMessageKey: 'sent' };
        await storage.settleDelivery(tenantId, held, { ...proof, outcome: 'confirmed' }, clock);
        const restore = await capture();
        for (let index = 1, ran = true; ran; index++) {
          if (index > 1) await restore();
          const commit = () => storage.commitDelivery(tenantId, held, clock);
          let repeated: ChannelRunRecord | null = null;
          let result: ChannelRunRecord;
          const repeat = async () => {
            repeated = await commit();
          };
          ({ ran, result } = await beforeWrite(index, repeat, commit));
          // The answer of this run is an error message, which was delivered.
          expect(result).toMatchObject({ state: 'failed', deliveredAt: clock });
          if (ran) expect(repeated).toMatchObject({ state: 'failed', deliveredAt: clock });
          expect((await lanes().findOne({}))?.activeRunId ?? null).toBeNull();
        }
      }));

    it('continues a run whose stored receipts look different from what this version writes', () =>
      scoped(async () => {
        const run = await ready('one', 'two');
        const [one, two] = run.receipts;
        const receipts = [
          {
            upload: null,
            attempts: 2,
            retryAt: null,
            outcome: 'retryable',
            operationId: one.operationId,
            later: { version: 2 },
          },
          two,
        ];
        await runs().updateOne({ runId: run.runId }, { $set: { receipts } });
        const started = await storage.beginDelivery(tenantId, fence(run), 'one', clock);
        expect(started.receipts[0]).toMatchObject({ outcome: 'inflight', attempts: 3 });
      }));

    it('leaves a send unknown when its server is gone, and refuses that server afterwards', () =>
      scoped(async () => {
        const held = fence(await ready('message'));
        await storage.beginDelivery(tenantId, held, 'message', clock);
        clock += 2 * LEASE;
        const next = (await claim('other'))!;
        expect(next.receipts).toMatchObject([{ outcome: 'unknown', attempts: 1 }]);
        const receipt = {
          operationId: 'message',
          attempts: 1,
          outcome: 'confirmed' as const,
          externalMessageKey: 'late',
        };
        await expect(
          storage.settleDelivery(tenantId, held, receipt, clock - 2 * LEASE),
        ).rejects.toMatchObject({ code: 'stale_fence' });
        await expect(
          storage.beginDelivery(tenantId, fence(next), 'message', clock),
        ).rejects.toMatchObject({ code: 'invalid_transition' });
      }));
  });

  describe('authority', () => {
    it.each(Object.entries(endings))('accepts nothing once %s', (_name, end) =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await reset();
          const refused = jest.fn();
          let accepted = false;
          const ending = async () => {
            // Only the write that keeps the thread follows the decision about the run.
            accepted = (await runs().countDocuments()) > 0;
            await end();
          };
          ({ ran } = await beforeWrite(index, ending, () =>
            admit(event('one')).catch(({ code }) => refused(code)),
          ));
          if (!ran) break;
          if (accepted) {
            expect(refused).not.toHaveBeenCalled();
            expect(await threads().countDocuments({ pending: true })).toBe(0);
          } else {
            expect(refused).toHaveBeenCalledWith('invalid_transition');
            expect(await runs().countDocuments()).toBe(0);
            expect(await threads().countDocuments()).toBe(0);
          }
          await expect(admit(event('two'))).rejects.toMatchObject({ code: 'invalid_transition' });
          expect(index).toBeLessThan(10);
        }
      }),
    );

    it('keeps nothing of an account that is deleted during an admission, even after a stop', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await reset();
          const attempt = () => admit(event('one')).catch(({ code }) => code);
          const { ran: hit, result } = await beforeWrite(index, () => eraseAccount(), attempt);
          ran = hit;
          if (!ran) break;
          expect(result).toBe('invalid_transition');
          expect(await traces()).toEqual(noTraces);
          for (let last = 1, stopped = true; stopped; last++) {
            await reset();
            let count = 0;
            let writes = 0;
            let phase: 'open' | 'deleting' | 'deleted' = 'open';
            const halt = () => {
              if (phase === 'deleted' && writes >= last) throw new Error('Server stopped');
            };
            const restore = interceptWrites(mongoose, {
              before: async () => {
                halt();
                if (phase !== 'open' || ++count !== index) return;
                phase = 'deleting';
                await eraseAccount();
                phase = 'deleted';
              },
              after: () => {
                if (phase === 'deleted') writes++;
                halt();
              },
            });
            await attempt();
            restore();
            stopped = writes >= last;
            await maintain();
            expect(await traces()).toEqual(noTraces);
          }
        }
      }));

    it('looks at each new row once and keeps those of a living account', () =>
      scoped(async () => {
        await admit(event('one'));
        await admit(event('hers', 'ben'));
        expect(await lanes().countDocuments({ unchecked: true })).toBe(2);
        expect(await threads().countDocuments({ unchecked: true })).toBe(2);
        await closeResponseScopes(mongoose, { userId: users.ben, tenantId });
        expect(await runAsSystem(() => storage.eraseLateRows(1))).toBe(true);
        while (await runAsSystem(() => storage.eraseLateRows(1)));
        expect(await traces()).toEqual({ runs: 1, lanes: 1, threads: 1 });
        expect(await traces(users.ben)).toMatchObject({ lanes: 0, threads: 0 });
        expect(await lanes().countDocuments({ unchecked: true })).toBe(0);
        await admit(event('two'));
        expect(await lanes().countDocuments({ unchecked: true })).toBe(0);
        expect(await threads().countDocuments({ unchecked: true })).toBe(0);
      }));

    it('frees the thread after a stop behind any write of the retirement', () =>
      scoped(async () => {
        const { run } = await admit(event('one'));
        await admit(event('two'));
        await claim();
        const lost = (await storage.claimAuthorityLost(
          await read(run.runId),
          'cleanup',
          clock,
          LEASE,
        ))!;
        const restore = await capture();
        for (let last = 1, stopped = true; stopped; last++) {
          if (last > 1) await restore();
          stopped = await stopAfter(last, () =>
            storage.finishAuthorityLost(tenantId, fence(lost), clock),
          );
          clock += 2 * LEASE;
          const open = await read(run.runId);
          if (activeStates.includes(open.state)) {
            const again = (await storage.claimAuthorityLost(open, 'cleanup', clock, LEASE))!;
            await storage.finishAuthorityLost(tenantId, fence(again), clock);
          }
          expect(await read(run.runId)).toMatchObject({ state: 'cancelled' });
          expect(await drain()).toEqual(['two']);
        }
      }));

    it('keeps a thread with the channel that was first used in it', () =>
      scoped(async () => {
        await threads().insertOne({
          tenantId,
          workspaceId: 'workspace',
          externalUserId: 'ann',
          externalThreadKey: 'C1:1',
          channelId: 'other',
          userId: users.ann,
        });
        const refused = { code: 'thread_route_changed' };
        await expect(admit(event('one'))).rejects.toMatchObject(refused);
        await threads().deleteMany({});
        const bind = () =>
          threads().insertOne({
            tenantId,
            workspaceId: 'workspace',
            externalUserId: 'ann',
            externalThreadKey: 'C1:1',
            channelId: 'other',
            userId: users.ann,
          });
        await expect(beforeWrite(1, bind, () => admit(event('one')))).rejects.toMatchObject(
          refused,
        );
        expect(await runs().countDocuments()).toBe(0);
      }));
  });

  describe('a thread whose first message is refused', () => {
    const pause = () =>
      mongoose.models.AgentChannel.collection.updateOne(
        { channelId },
        { $set: { status: 'disabled' } },
      );
    const resume = () =>
      mongoose.models.AgentChannel.collection.updateOne(
        { channelId },
        { $set: { status: 'active' } },
      );
    const attempt = (name: string) =>
      admit(event(name)).then(
        () => true,
        (error: Error) => {
          if (error instanceof ChannelRunConflict || error.message === 'Server stopped')
            return false;
          throw error;
        },
      );
    /** A thread is bound exactly when a run uses it. */
    const expectBound = async () => {
      const used = (await runs().countDocuments()) > 0;
      expect(await threads().countDocuments()).toBe(used ? 1 : 0);
      return used;
    };

    it('is free again, also when the server stops behind any write', () =>
      scoped(async () => {
        const seen = new Set<boolean>();
        for (let index = 1, ran = true; ran; index++) {
          for (let last = 1, stopped = true; stopped; last++) {
            await reset();
            const result = await overtakenBy(index, last, pause, () => attempt('one'));
            ran = result.ran;
            stopped = result.stopped;
            if (!ran) break;
            if (stopped) await maintain();
            seen.add(await expectBound());
          }
        }
        expect(seen).toEqual(new Set([false, true]));
      }));

    it('stays bound for a second message that is accepted at the same time', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await reset();
          // The first message is refused after its run is stored, the second one comes in anywhere.
          let paused = false;
          const restore = interceptWrites(mongoose, {
            before: async ({ name, collection }) => {
              if (paused || name !== 'insertOne' || collection !== runs().collectionName) return;
              paused = true;
              await pause();
            },
          });
          const second = async () => {
            if (paused) await resume();
            paused = true;
            expect(await attempt('two')).toBe(true);
          };
          const { result, ran: hit } = await beforeWrite(index, second, () =>
            attempt('one'),
          ).finally(restore);
          ran = hit;
          if (!ran) {
            expect(result).toBe(false);
            break;
          }
          await maintain();
          expect(await expectBound()).toBe(true);
          expect(await threads().countDocuments({ pending: true })).toBe(0);
        }
      }));

    it('is bound again by a message whose thread the cleanup has freed', () =>
      scoped(async () => {
        for (let index = 1, ran = true; ran; index++) {
          await reset();
          const result = await beforeWrite(
            index,
            () => runAsSystem(() => storage.eraseLateRows(100)),
            () => attempt('one'),
          );
          ran = result.ran;
          expect(result.result).toBe(true);
          expect(await expectBound()).toBe(true);
          expect(await threads().countDocuments({ pending: true })).toBe(0);
        }
      }));
  });

  describe('the Stop button', () => {
    const press = (eventAt: number, actorId?: Person) =>
      storage.observeThreadStop(scope(actorId), eventAt, clock);

    it('keeps the target of the first request, also in parallel and after a stop', () =>
      scoped(async () => {
        await admit(event('one'));
        const run = (await claim())!;
        const restore = await capture();
        for (let last = 1, stopped = true; stopped; last++) {
          if (last > 1) await restore();
          stopped = await stopAfter(last, () => press(clock + 1));
          clock += 1;
          const results = await Promise.all(Array.from({ length: 5 }, () => press(clock)));
          for (const result of results) expect(result?.run.runId).toBe(run.runId);
          expect(await lanes().countDocuments({ stopObservation: { $exists: true } })).toBe(1);
        }
      }));

    it('obeys the newest click only, whichever is stored first', () =>
      scoped(async () => {
        await admit(event('one'));
        await claim();
        const restore = await capture();
        for (let round = 0; round < 10; round++) {
          if (round > 0) await restore();
          const at = clock;
          clock += 10;
          await Promise.all([3, 1, 5, 2, 4].map((offset) => press(at + offset)));
          expect(await press(at + 4)).toBeNull();
          expect(await press(at + 5)).not.toBeNull();
          const [{ stopObservation }] = await lanes()
            .find({ stopObservation: { $exists: true } })
            .toArray();
          expect(stopObservation.eventAt).toBe(at + 5);
        }
      }));

    it('replaces an older click that is inserted while the newest one tries to insert', () =>
      scoped(async () => {
        await admit(event('one'));
        await claim();
        const at = clock;
        clock += 10;
        const restore = interceptWrites(mongoose, {
          before: async ({ name, collection }) => {
            if (name !== 'updateOne' || collection !== lanes().collectionName) return;
            restore();
            // The server looks for a row, finds none and inserts one. The older click comes between.
            expect(await press(at + 1)).not.toBeNull();
            await lanes().insertOne({ tenantId, laneId: `stop:${stopScopeKey(scope())}` });
          },
        });
        expect(await press(at + 5)).not.toBeNull();
        expect(await press(at + 4)).toBeNull();
        expect(await lanes().countDocuments({ 'stopObservation.eventAt': at + 5 })).toBe(1);
      }));

    it('respects a click that a server without this change stored on the lane', () =>
      scoped(async () => {
        await admit(event('one'));
        const run = (await claim())!;
        clock += 10;
        const scopeId = stopScopeKey(scope());
        const eventAt = clock - 1;
        const old = { scopeId, eventAt, before: eventAt, runId: run.runId, epoch: run.leaseEpoch };
        await lanes().updateOne({ laneId: run.laneId }, { $set: { stopObservation: old } });
        expect(await press(eventAt - 1)).toBeNull();
        expect((await press(eventAt))?.run.runId).toBe(run.runId);
        expect(await lanes().countDocuments({ stopObservation: { $exists: true } })).toBe(1);
        expect((await press(clock))?.run.runId).toBe(run.runId);
        expect(await press(eventAt)).toBeNull();
      }));

    /** How a server without this change looks up the target of a click, and what it stores. */
    const pressOnOlderServer = async (eventAt: number) => {
      const [scopeId, laneId] = [stopScopeKey(scope()), laneKey(scope())];
      const found = await lanes().findOne({ tenantId, 'stopObservation.scopeId': scopeId });
      const known = found?.stopObservation;
      if (
        known &&
        (known.eventAt > eventAt || (known.eventAt === eventAt && found.laneId !== laneId))
      )
        return null;
      if (known?.eventAt === eventAt) return known.runId ?? null;
      const lane = await lanes().findOne({ laneId });
      const times = { claimCheckedAt: { $lte: eventAt }, receivedAt: { $lte: eventAt } };
      const run = await runs().findOne({ runId: lane?.activeRunId, ...times });
      const target = run && { runId: run.runId, epoch: run.leaseEpoch };
      const stopObservation = { scopeId, eventAt, before: eventAt, ...target };
      await lanes().updateOne({ laneId }, { $set: { stopObservation } });
      return run?.runId ?? null;
    };

    it('lets a server without this change repeat a click that stopped halfway', () =>
      scoped(async () => {
        await admit(event('one'));
        const run = (await claim())!;
        clock += 10;
        const eventAt = clock;
        expect((await press(eventAt))?.run.runId).toBe(run.runId);
        expect(await pressOnOlderServer(eventAt)).toBe(run.runId);
        expect((await press(eventAt))?.run.runId).toBe(run.runId);
        await admit(event('two'));
        clock += 10;
        expect(await pressOnOlderServer(clock)).toBe(run.runId);
        expect(await press(eventAt)).toBeNull();
        expect((await press(clock))?.run.runId).toBe(run.runId);
      }));

    it('leaves nothing behind for an account that is deleted meanwhile', () =>
      scoped(async () => {
        for (const stops of [false, true]) {
          await reset();
          const late = () => (stops ? stopAfter(1, () => press(clock)) : press(clock));
          const restore = interceptWrites(mongoose, {
            before: async () => {
              restore();
              await eraseAccount();
            },
          });
          await late();
          if (stops) await maintain();
          expect(await traces()).toEqual(noTraces);
        }
      }));
  });
});

describe('beside servers that still use transactions', () => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies['replica set']();
    stop = server.stop;
    await mongoose.connect(server.uri, { autoIndex: false });
    createModels(mongoose);
    storage = createChannelRunStorage(mongoose);
    await scoped(seedInitial);
    resetPrepared = await capture();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });

  it('accepts an event once and works on one run per thread', () =>
    scoped(async () => {
      await reset();
      await storage.admit(event('warm', 'ben'), clock);
      const restore = await capture();
      for (let round = 0; round < 25; round++) {
        if (round > 0) await restore();
        await Promise.allSettled([
          admitInTransaction(event('same')),
          admit(event('same')),
          admitInTransaction(event('old')),
          admit(event('new')),
        ]);
        expect(await runs().countDocuments({ 'principal.userId': users.ann })).toBe(3);
        const claims = await Promise.allSettled([
          claimInTransaction(),
          claim('a'),
          claimInTransaction(),
          claim('b'),
          claim('c'),
        ]);
        const leased = claims.flatMap((result) =>
          result.status === 'fulfilled' && result.value ? [result.value] : [],
        );
        expect(new Set(leased.map(({ laneId }) => laneId)).size).toBe(leased.length);
        for (const run of leased) {
          const lane = await lanes().findOne({ laneId: run.laneId });
          expect(lane?.activeRunId).toBe(run.runId);
          expect(await read(run.runId)).toMatchObject({
            leaseOwner: run.leaseOwner,
            leaseEpoch: 1,
          });
        }
      }
    }));
});
