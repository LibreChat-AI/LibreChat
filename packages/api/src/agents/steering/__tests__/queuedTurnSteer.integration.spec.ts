import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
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
});
