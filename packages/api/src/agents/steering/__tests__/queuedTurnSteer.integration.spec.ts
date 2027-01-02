import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { handleSteerRequest } from '../request';

jest.mock('../runtime', () => ({
  ...jest.requireActual('../runtime'),
  isSteeringSupported: jest.fn(() => true),
  isSteerPreemptSupported: jest.fn(() => true),
}));

let mongo: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let models: ReturnType<typeof createModels>;
const userId = new mongoose.Types.ObjectId();
const otherUserId = new mongoose.Types.ObjectId();
const convoId = 'convo-steer-atomic';

const queuedDeps = (expedite = jest.fn()) => ({
  claim: methods.claimAgentQueuedTurnForSteer,
  confirmLease: methods.confirmAgentQueuedTurnSteerLease,
  cancel: methods.cancelAgentQueuedTurn,
  release: methods.releaseAgentQueuedTurn,
  expedite,
});

const enqueueRow = (conversationId = convoId) =>
  methods.enqueueAgentQueuedTurn({
    user: userId,
    conversationId,
    agentId: 'agent_1',
    parentMessageId: 'msg-parent',
    clientRequestId: `req-${new mongoose.Types.ObjectId().toString()}`,
    text: 'Follow up with context',
    files: [{ file_id: 'file-1', filename: 'notes.txt', type: 'text/plain' }],
    quotes: ['important excerpt'],
    manualSkills: ['research'],
  });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  models = createModels(mongoose);
  methods = createMethods(mongoose);
  await models.AgentQueuedTurn.createIndexes();
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await Promise.all([
    models.AgentQueuedTurn.deleteMany({}),
    models.AgentQueuedTurnSequence.deleteMany({}),
  ]);
  GenerationJobManager.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
    cleanupOnComplete: false,
  });
  GenerationJobManager.initialize();
});

afterEach(async () => GenerationJobManager.destroy());

describe('POST /steer atomic queuedTurnId handoff', () => {
  it('restores the row with files, quotes, and skills on refusal and marks dead on unknown outcome', async () => {
    const { turn } = await enqueueRow();
    const expedite = jest.fn();
    const refused = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: turn.text,
        clientSteerId: 'steer-1',
        queuedTurnId: turn.queuedTurnId,
      },
      { queuedTurns: queuedDeps(expedite) },
    );
    expect(refused).toMatchObject({ status: 404, body: { code: 'NO_ACTIVE_RUN' } });
    expect(expedite).toHaveBeenCalledWith({
      user: userId.toString(),
      conversationId: convoId,
      settled: true,
    });
    const rows = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(rows).toEqual([
      expect.objectContaining({
        queuedTurnId: turn.queuedTurnId,
        sequence: turn.sequence,
        status: 'queued',
        files: [expect.objectContaining({ file_id: 'file-1', filename: 'notes.txt' })],
        quotes: ['important excerpt'],
        manualSkills: ['research'],
      }),
    ]);

    await GenerationJobManager.createJob(convoId, userId.toString());
    const failingJobs = {
      getJob: GenerationJobManager.getJob.bind(GenerationJobManager),
      requestPreempt: GenerationJobManager.requestPreempt.bind(GenerationJobManager),
      emitChunkFromAnyReplica:
        GenerationJobManager.emitChunkFromAnyReplica.bind(GenerationJobManager),
      steering: {
        ...GenerationJobManager.steering,
        enqueueWithReceipt: jest.fn(async () => {
          throw new Error('redis down');
        }),
        getReceipt: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('redis down')),
      },
    };
    await expect(
      handleSteerRequest(
        { id: userId.toString() },
        {
          conversationId: convoId,
          text: turn.text,
          clientSteerId: 'steer-err',
          queuedTurnId: turn.queuedTurnId,
        },
        { jobs: failingJobs as never, queuedTurns: queuedDeps() },
      ),
    ).rejects.toThrow('redis down');
    const [afterUnknown] = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(afterUnknown).toMatchObject({
      queuedTurnId: turn.queuedTurnId,
      status: 'dead',
      terminalReceipt: expect.objectContaining({
        failure: expect.objectContaining({ code: 'STEER_DELIVERY_UNCERTAIN' }),
      }),
    });

    await GenerationJobManager.completeJob(convoId);
    const heldExpedite = jest.fn();
    const heldRefused = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: turn.text,
        clientSteerId: 'steer-held-refused',
        queuedTurnId: turn.queuedTurnId,
      },
      { queuedTurns: queuedDeps(heldExpedite) },
    );
    expect(heldRefused).toMatchObject({ status: 404, body: { code: 'NO_ACTIVE_RUN' } });
    expect(heldExpedite).not.toHaveBeenCalled();
    const [stillDead] = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(stillDead).toMatchObject({
      queuedTurnId: turn.queuedTurnId,
      status: 'dead',
      terminalReceipt: expect.objectContaining({
        failure: expect.objectContaining({ code: 'STEER_DELIVERY_UNCERTAIN' }),
      }),
    });
  });

  it('sends once on concurrent requests, replays same clientSteerId, and refuses foreign rows', async () => {
    await GenerationJobManager.createJob(convoId, userId.toString());
    const { turn } = await enqueueRow();
    const otherChat = await enqueueRow('other-convo');
    const deps = { queuedTurns: queuedDeps() };

    const [wrongUser, wrongChat] = await Promise.all([
      handleSteerRequest(
        { id: otherUserId.toString() },
        {
          conversationId: convoId,
          text: turn.text,
          clientSteerId: 's-u',
          queuedTurnId: turn.queuedTurnId,
        },
        deps,
      ),
      handleSteerRequest(
        { id: userId.toString() },
        {
          conversationId: convoId,
          text: turn.text,
          clientSteerId: 's-c',
          queuedTurnId: otherChat.turn.queuedTurnId,
        },
        deps,
      ),
    ]);
    expect(wrongUser).toMatchObject({ status: 404, body: { code: 'QUEUED_TURN_NOT_FOUND' } });
    expect(wrongChat).toMatchObject({ status: 404, body: { code: 'QUEUED_TURN_NOT_FOUND' } });

    const [a, b] = await Promise.all([
      handleSteerRequest(
        { id: userId.toString() },
        {
          conversationId: convoId,
          text: turn.text,
          clientSteerId: 'tab-1',
          queuedTurnId: turn.queuedTurnId,
        },
        deps,
      ),
      handleSteerRequest(
        { id: userId.toString() },
        {
          conversationId: convoId,
          text: turn.text,
          clientSteerId: 'tab-2',
          queuedTurnId: turn.queuedTurnId,
        },
        deps,
      ),
    ]);
    const [winner, loser, winnerClientId] = a.status === 202 ? [a, b, 'tab-1'] : [b, a, 'tab-2'];
    expect(winner).toMatchObject({ status: 202, body: { queuedTurnHandled: true } });
    expect(loser).toMatchObject({
      status: 409,
      body: { code: 'QUEUED_TURN_ALREADY_HANDLED', queuedTurnHandled: true },
    });

    const repeat = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: turn.text,
        clientSteerId: winnerClientId,
        queuedTurnId: turn.queuedTurnId,
      },
      deps,
    );
    expect(repeat).toMatchObject({
      status: 202,
      body: { steerId: winner.body.steerId, replayed: true, queuedTurnHandled: true },
    });
    expect(await GenerationJobManager.steering.peek(convoId)).toHaveLength(1);
  });

  it('prevents double delivery on lease expiry, recovers crash claims safely, and handles old-page requests once', async () => {
    await GenerationJobManager.createJob(convoId, userId.toString());
    const { turn: stalled } = await enqueueRow();
    let releaseAccess!: () => void;
    let enteredAccess!: () => void;
    const accessStarted = new Promise<void>((r) => {
      enteredAccess = r;
    });
    const accessGate = new Promise<void>((r) => {
      releaseAccess = r;
    });
    const inFlight = handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: stalled.text,
        clientSteerId: 'stalled-steer',
        queuedTurnId: stalled.queuedTurnId,
      },
      {
        queuedTurns: queuedDeps(),
        checkAgentAccess: async () => {
          enteredAccess();
          await accessGate;
          return true;
        },
      },
    );
    await accessStarted;
    const past = new Date(Date.now() - 1000);
    await models.AgentQueuedTurn.updateOne(
      { _id: stalled.queuedTurnId },
      { $set: { claimUntil: past } },
    );
    const workerClaim = await methods.claimNextAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: stalled.queuedTurnId,
      claimId: 'worker-delivery-1',
      claimBy: 'agent-queued-turn:worker',
      now: new Date(),
      leaseUntil: new Date(Date.now() + 60_000),
    });
    expect(workerClaim.outcome).toBe('acquired');
    releaseAccess();
    expect(await inFlight).toMatchObject({
      status: 409,
      body: { code: 'QUEUED_TURN_ALREADY_HANDLED', queuedTurnHandled: true },
    });
    expect(await GenerationJobManager.steering.peek(convoId)).toHaveLength(0);
    await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: stalled.queuedTurnId,
    });

    const { turn: phase1 } = await enqueueRow();
    await methods.claimAgentQueuedTurnForSteer({
      user: userId,
      conversationId: convoId,
      queuedTurnId: phase1.queuedTurnId,
      claimId: 'crash-1',
      claimBy: 'steer',
      leaseUntil: past,
    });
    const afterPhase1 = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(afterPhase1).toEqual([
      expect.objectContaining({
        queuedTurnId: phase1.queuedTurnId,
        status: 'queued',
        quotes: ['important excerpt'],
        manualSkills: ['research'],
      }),
    ]);

    await methods.claimAgentQueuedTurnForSteer({
      user: userId,
      conversationId: convoId,
      queuedTurnId: phase1.queuedTurnId,
      claimId: 'crash-2',
      claimBy: 'steer',
      leaseUntil: new Date(Date.now() + 60_000),
    });
    expect(
      await methods.confirmAgentQueuedTurnSteerLease({
        user: userId,
        conversationId: convoId,
        queuedTurnId: phase1.queuedTurnId,
        claimId: 'crash-2',
        claimBy: 'steer',
        leaseUntil: past,
      }),
    ).toBe(true);
    const workerAfterPhase2 = await methods.claimNextAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: phase1.queuedTurnId,
      claimId: 'worker-delivery-2',
      claimBy: 'agent-queued-turn:worker',
      now: new Date(),
      leaseUntil: new Date(Date.now() + 60_000),
    });
    expect(workerAfterPhase2).toEqual({ outcome: 'missing', claim: null });
    const [afterPhase2] = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(afterPhase2).toMatchObject({
      queuedTurnId: phase1.queuedTurnId,
      status: 'dead',
      terminalReceipt: expect.objectContaining({
        failure: expect.objectContaining({ code: 'STEER_DELIVERY_UNCERTAIN' }),
      }),
    });

    const { turn: legacy } = await enqueueRow();
    const cancelled = await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: legacy.queuedTurnId,
    });
    expect(cancelled.outcome).toBe('cancelled');
    const oldPageSteer = await handleSteerRequest(
      { id: userId.toString() },
      { conversationId: convoId, text: legacy.text, clientSteerId: 'old-page-steer' },
      { queuedTurns: queuedDeps() },
    );
    expect(oldPageSteer.status).toBe(202);
    expect(oldPageSteer.body.queuedTurnHandled).toBeUndefined();
    expect(await GenerationJobManager.steering.peek(convoId)).toHaveLength(1);
  });

  it('guards live enqueuing cancel, re-reads after recovery race, extends lease for plugins, returns QUEUED_TURN_BUSY, and handles unreadable Redis and lost confirmLease', async () => {
    await GenerationJobManager.createJob(convoId, userId.toString());

    // Item 3: user cancel refused while steer:enqueuing is live; finish checks cancel outcome.
    const { turn: enqueuingRow } = await enqueueRow();
    await methods.claimAgentQueuedTurnForSteer({
      user: userId,
      conversationId: convoId,
      queuedTurnId: enqueuingRow.queuedTurnId,
      claimId: 'claim-enq',
      claimBy: 'steer',
      leaseUntil: new Date(Date.now() + 60_000),
    });
    expect(
      await methods.confirmAgentQueuedTurnSteerLease({
        user: userId,
        conversationId: convoId,
        queuedTurnId: enqueuingRow.queuedTurnId,
        claimId: 'claim-enq',
        claimBy: 'steer',
        leaseUntil: new Date(Date.now() + 60_000),
      }),
    ).toBe(true);
    const otherTabCancel = await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: enqueuingRow.queuedTurnId,
    });
    expect(otherTabCancel.outcome).toBe('not_cancellable');

    // Item 8: second row in the same lane returns QUEUED_TURN_BUSY (not RUN_REPLACED).
    const { turn: secondRow } = await enqueueRow();
    const busy = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: secondRow.text,
        clientSteerId: 'busy-steer',
        queuedTurnId: secondRow.queuedTurnId,
      },
      { queuedTurns: queuedDeps() },
    );
    expect(busy).toMatchObject({ status: 409, body: { code: 'QUEUED_TURN_BUSY' } });
    await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: secondRow.queuedTurnId,
    });

    const ownCancel = await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: enqueuingRow.queuedTurnId,
      steerClaimId: 'claim-enq',
    });
    expect(ownCancel.outcome).toBe('cancelled');

    const { turn: badCancelRow } = await enqueueRow();
    let capturedClaimId = '';
    const unhandled = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: badCancelRow.text,
        clientSteerId: 'unhandled-cancel',
        queuedTurnId: badCancelRow.queuedTurnId,
      },
      {
        queuedTurns: {
          ...queuedDeps(),
          cancel: async (input) => {
            capturedClaimId = input.steerClaimId ?? '';
            return { outcome: 'not_cancellable' };
          },
        },
      },
    );
    expect(unhandled.status).toBe(202);
    expect(unhandled.body.queuedTurnHandled).toBeUndefined();
    expect(capturedClaimId).not.toBe('');
    await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: badCancelRow.queuedTurnId,
      steerClaimId: capturedClaimId,
    });

    // Item 6: claimNextAgentQueuedTurn re-reads after expired steer:enqueuing recovery race.
    const { turn: raceRow } = await enqueueRow();
    const past = new Date(Date.now() - 1000);
    await methods.claimAgentQueuedTurnForSteer({
      user: userId,
      conversationId: convoId,
      queuedTurnId: raceRow.queuedTurnId,
      claimId: 'race-enq',
      claimBy: 'steer',
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await methods.confirmAgentQueuedTurnSteerLease({
      user: userId,
      conversationId: convoId,
      queuedTurnId: raceRow.queuedTurnId,
      claimId: 'race-enq',
      claimBy: 'steer',
      leaseUntil: past,
    });
    const origUpdateMany = models.AgentQueuedTurn.updateMany.bind(models.AgentQueuedTurn);
    let releasedInRace = false;
    const updateSpy = jest.spyOn(models.AgentQueuedTurn, 'updateMany').mockImplementation((async (
      ...args: Parameters<typeof origUpdateMany>
    ) => {
      if (!releasedInRace) {
        releasedInRace = true;
        await methods.releaseAgentQueuedTurn({
          user: userId,
          conversationId: convoId,
          queuedTurnId: raceRow.queuedTurnId,
          claimId: 'race-enq',
          claimBy: 'steer:enqueuing',
          disposition: 'retry',
          availableAt: new Date(Date.now() - 5000),
        });
      }
      return origUpdateMany(...args);
    }) as typeof origUpdateMany);
    try {
      const acquired = await methods.claimNextAgentQueuedTurn({
        user: userId,
        conversationId: convoId,
        queuedTurnId: raceRow.queuedTurnId,
        claimId: 'worker-after-race',
        claimBy: 'agent-queued-turn:worker',
        now: new Date(),
        leaseUntil: new Date(Date.now() + 60_000),
      });
      expect(acquired.outcome).toBe('acquired');
    } finally {
      updateSpy.mockRestore();
      await methods.cancelAgentQueuedTurn({
        user: userId,
        conversationId: convoId,
        queuedTurnId: raceRow.queuedTurnId,
      });
    }

    // Item 7: Phase 1 lease covers configured plugin submission timeout.
    const { turn: pluginRow } = await enqueueRow();
    const beforeClaim = Date.now();
    let observedLeaseMs = 0;
    const res = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: pluginRow.text,
        clientSteerId: 'plugin-lease',
        queuedTurnId: pluginRow.queuedTurnId,
      },
      {
        queuedTurns: queuedDeps(),
        pluginHookSource: {
          hasHooks: () => true,
          register: () => 0,
          submissionPlugins: () => ({ limitMs: 60_000, unanswered: [], onGuardFailure: undefined }),
          checkSubmission: async () => ({ ok: true, context: [] }),
        },
        checkAgentAccess: async () => {
          const doc = await models.AgentQueuedTurn.findById(pluginRow.queuedTurnId).lean();
          observedLeaseMs = (doc?.claimUntil?.getTime() ?? 0) - beforeClaim;
          return true;
        },
      },
    );
    expect(res).toMatchObject({ status: 202, body: { queuedTurnHandled: true } });
    expect(observedLeaseMs).toBeGreaterThanOrEqual(60_000);

    // Item 9: unreadable RedisJobStore enqueue result throws and dead-letters as uncertain (never NO_ACTIVE_RUN).
    const fakeRedis = {
      eval: jest.fn(async () => '{malformed-json'),
      hdel: jest.fn(async () => 0),
    };
    const redisStore = new RedisJobStore(fakeRedis as never);
    await expect(
      redisStore.enqueueSteerWithReceipt(
        convoId,
        { steerId: 's1', text: 'hi', userId: userId.toString(), createdAt: Date.now() },
        {
          clientSteerId: 'c1',
          fingerprint: 'fp',
          userId: userId.toString(),
          generationCreatedAt: 1,
        },
        false,
        1,
      ),
    ).rejects.toThrow('Malformed steer enqueue receipt');

    const { turn: malformedRow } = await enqueueRow();
    const malformedJobs = {
      getJob: GenerationJobManager.getJob.bind(GenerationJobManager),
      requestPreempt: GenerationJobManager.requestPreempt.bind(GenerationJobManager),
      emitChunkFromAnyReplica:
        GenerationJobManager.emitChunkFromAnyReplica.bind(GenerationJobManager),
      steering: {
        ...GenerationJobManager.steering,
        enqueueWithReceipt: redisStore.enqueueSteerWithReceipt.bind(redisStore),
        getReceipt: jest.fn(async () => null),
      },
    };
    await expect(
      handleSteerRequest(
        { id: userId.toString() },
        {
          conversationId: convoId,
          text: malformedRow.text,
          clientSteerId: 'malformed-reply',
          queuedTurnId: malformedRow.queuedTurnId,
        },
        { jobs: malformedJobs as never, queuedTurns: queuedDeps() },
      ),
    ).rejects.toThrow('Malformed steer enqueue receipt');
    const [afterMalformed] = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(afterMalformed).toMatchObject({
      queuedTurnId: malformedRow.queuedTurnId,
      status: 'dead',
      terminalReceipt: expect.objectContaining({
        failure: expect.objectContaining({ code: 'STEER_DELIVERY_UNCERTAIN' }),
      }),
    });
    await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: malformedRow.queuedTurnId,
    });

    // Item 10: confirmLease commits in Mongo then throws (lost reply) -> immediately restored to queued.
    const { turn: lostConfirmRow } = await enqueueRow();
    await expect(
      handleSteerRequest(
        { id: userId.toString() },
        {
          conversationId: convoId,
          text: lostConfirmRow.text,
          clientSteerId: 'lost-confirm',
          queuedTurnId: lostConfirmRow.queuedTurnId,
        },
        {
          queuedTurns: {
            ...queuedDeps(),
            confirmLease: async (input) => {
              await methods.confirmAgentQueuedTurnSteerLease(input);
              throw new Error('mongo reply lost');
            },
          },
        },
      ),
    ).rejects.toThrow('mongo reply lost');
    const [afterLostConfirm] = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(afterLostConfirm).toMatchObject({
      queuedTurnId: lostConfirmRow.queuedTurnId,
      status: 'queued',
    });
    await methods.cancelAgentQueuedTurn({
      user: userId,
      conversationId: convoId,
      queuedTurnId: lostConfirmRow.queuedTurnId,
    });

    // Round 3 Item 3: finish() retries its fenced cancel once if the first cancel throws.
    const { turn: retryCancelRow } = await enqueueRow();
    let cancelAttempts = 0;
    const retried = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: retryCancelRow.text,
        clientSteerId: 'retry-finish-cancel',
        queuedTurnId: retryCancelRow.queuedTurnId,
      },
      {
        queuedTurns: {
          ...queuedDeps(),
          cancel: async (input) => {
            cancelAttempts++;
            if (cancelAttempts === 1) {
              throw new Error('transient mongo error');
            }
            return methods.cancelAgentQueuedTurn(input);
          },
        },
      },
    );
    expect(retried).toMatchObject({ status: 202, body: { queuedTurnHandled: true } });
    const afterRetryCancel = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(afterRetryCancel).toEqual([]);

    // Idempotent delivery ignores queuedTurnId even when queuedTurns deps are wired.
    const { turn: ignoredRow } = await enqueueRow();
    const delivered = await handleSteerRequest(
      { id: userId.toString() },
      {
        conversationId: convoId,
        text: 'trigger delivery payload',
        clientSteerId: 'idempotent-ignores-queued',
        queuedTurnId: ignoredRow.queuedTurnId,
      },
      {
        requireIdempotentDelivery: true,
        queuedTurns: queuedDeps(),
      },
    );
    expect(delivered.status).toBe(202);
    expect(delivered.body.queuedTurnHandled).toBeUndefined();
    const [untouched] = await methods.listAgentQueuedTurnReceipts({
      user: userId,
      conversationId: convoId,
    });
    expect(untouched).toMatchObject({
      queuedTurnId: ignoredRow.queuedTurnId,
      status: 'queued',
    });
  });
});
