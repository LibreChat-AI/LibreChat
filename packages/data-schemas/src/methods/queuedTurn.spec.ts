import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ReasoningEffort, MAX_FILE_TEXT_PREVIEW_LENGTH } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  IAgentQueuedTurnDocument,
  IAgentQueuedTurnSequenceDocument,
} from '~/types/queuedTurn';
import {
  AgentQueuedTurnCapacityError,
  AgentQueuedTurnConflictError,
  AgentQueuedTurnLaneRetiredError,
  createAgentQueuedTurnMethods,
  type AgentQueuedTurnMethods,
} from './queuedTurn';
import {
  createAgentQueuedTurnModel,
  createAgentQueuedTurnSequenceModel,
} from '../models/queuedTurn';

const DB_SETUP_TIMEOUT_MS = 60_000;
const START = new Date('2026-08-30T12:00:00.000Z');
const LATER = new Date(START.getTime() + 60_000);
let mongoServer: MongoMemoryServer;
let Turn: Model<IAgentQueuedTurnDocument>;
let Sequence: Model<IAgentQueuedTurnSequenceDocument>;
let methods: AgentQueuedTurnMethods;
let user: mongoose.Types.ObjectId;
let counter = 0;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Turn = createAgentQueuedTurnModel(mongoose);
  Sequence = createAgentQueuedTurnSequenceModel(mongoose);
  await Promise.all([Turn.init(), Sequence.init()]);
  methods = createAgentQueuedTurnMethods(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await Promise.all([Turn.deleteMany({}), Sequence.deleteMany({})]);
  user = new mongoose.Types.ObjectId();
  counter += 1;
});

function enqueueInput(
  overrides: Partial<Parameters<typeof methods.enqueueAgentQueuedTurn>[0]> = {},
) {
  return {
    user,
    tenantId: 'tenant-1',
    conversationId: 'conversation-1',
    agentId: 'agent-1',
    parentMessageId: 'parent-1',
    clientRequestId: `request-${counter}`,
    text: 'follow up',
    availableAt: START,
    ...overrides,
  };
}

function claimInput(
  queuedTurnId: string,
  overrides: Partial<Parameters<typeof methods.claimNextAgentQueuedTurn>[0]> = {},
) {
  return {
    user,
    tenantId: 'tenant-1',
    conversationId: 'conversation-1',
    queuedTurnId,
    claimId: 'claim-1',
    claimBy: 'worker-1',
    now: START,
    leaseUntil: LATER,
    ...overrides,
  };
}

function rootLineageId(parentMessageId = 'parent-1') {
  return `root:${createHash('sha256').update(parentMessageId).digest('base64url')}`;
}

describe('agent queued turn methods', () => {
  it.each(['a'.repeat(257), 'a'.repeat(256) + '_'])(
    'persists and replays a maximum-length response parent without changing lineage',
    async (parentMessageId) => {
      const input = enqueueInput({ parentMessageId });
      const first = await methods.enqueueAgentQueuedTurn(input);
      expect(first.turn.parentMessageId).toBe(parentMessageId);
      await expect(methods.enqueueAgentQueuedTurn(input)).resolves.toMatchObject({
        replayed: true,
        turn: { queuedTurnId: first.turn.queuedTurnId, parentMessageId },
      });
      const stored = await Turn.findById(first.turn.queuedTurnId).lean();
      expect(stored?.parentMessageId).toBe(parentMessageId);
      await expect(
        methods.getEffectiveAgentQueuedTurnPredecessor({
          ...input,
          sequence: first.turn.sequence,
          rootParentMessageId: parentMessageId,
        }),
      ).resolves.toMatchObject({ lineagePredecessorId: rootLineageId(parentMessageId) });
    },
  );

  it('rejects oversized response parents before reserving a lane or writing a row', async () => {
    await expect(
      methods.enqueueAgentQueuedTurn(enqueueInput({ parentMessageId: 'a'.repeat(258) })),
    ).rejects.toBeInstanceOf(TypeError);
    expect(await Turn.countDocuments()).toBe(0);
    expect(await Sequence.countDocuments()).toBe(0);
  });

  it('normalizes payloads, replays the same request, and conflicts on changed content', async () => {
    const input = enqueueInput({
      text: '  follow up  ',
      files: [
        { file_id: ' file-1 ', filename: ' report.pdf ', llmDeliveryPath: 'text' },
        { file_id: 'file-1', filename: 'ignored duplicate' },
      ],
      quotes: [' quote ', '', 'second'],
      manualSkills: [' skill-a ', 'skill-a'],
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      expectedPredecessorCreatedAt: 42,
    });

    const first = await methods.enqueueAgentQueuedTurn(input);
    const replay = await methods.enqueueAgentQueuedTurn({
      ...input,
      text: 'follow up',
      /** Older replicas do not know the display-only delivery marker; their retry
       * must still replay the same accepted intent during a rolling deployment. */
      files: [{ file_id: 'file-1', filename: 'report.pdf' }],
      quotes: ['quote', 'second'],
      manualSkills: ['skill-a'],
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
    });

    expect(first.replayed).toBe(false);
    expect(first.turn).toMatchObject({
      queuedTurnId: expect.any(String),
      agentId: 'agent-1',
      parentMessageId: 'parent-1',
      sequence: 1,
      status: 'queued',
      text: 'follow up',
      files: [{ file_id: 'file-1', filename: 'report.pdf', llmDeliveryPath: 'text' }],
      quotes: ['quote', 'second'],
      manualSkills: ['skill-a'],
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      expectedPredecessorCreatedAt: 42,
    });
    expect(replay).toMatchObject({
      replayed: true,
      turn: {
        queuedTurnId: first.turn.queuedTurnId,
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      },
    });
    await expect(methods.listActiveAgentQueuedTurns(input)).resolves.toEqual([
      expect.objectContaining({
        queuedTurnId: first.turn.queuedTurnId,
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      }),
    ]);
    await expect(
      methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId)),
    ).resolves.toMatchObject({
      outcome: 'acquired',
      claim: { reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high } },
    });
    await expect(
      methods.enqueueAgentQueuedTurn({ ...input, agentId: 'agent-2' }),
    ).rejects.toBeInstanceOf(AgentQueuedTurnConflictError);
    await expect(
      methods.enqueueAgentQueuedTurn({
        ...input,
        parentMessageId: 'different-parent',
      }),
    ).rejects.toBeInstanceOf(AgentQueuedTurnConflictError);
    await expect(
      methods.enqueueAgentQueuedTurn({
        ...input,
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.low },
      }),
    ).rejects.toBeInstanceOf(AgentQueuedTurnConflictError);
    expect(await Turn.countDocuments()).toBe(1);
  });

  it('keeps that a turn was sent after a stop, and replays it from a replica without the field', async () => {
    const input = enqueueInput({ expectedPredecessorCreatedAt: 42 });
    const { turn } = await methods.enqueueAgentQueuedTurn({ ...input, afterStop: true });
    expect(turn.afterStop).toBe(true);
    await expect(methods.enqueueAgentQueuedTurn(input)).resolves.toMatchObject({
      replayed: true,
      turn: { queuedTurnId: turn.queuedTurnId, afterStop: true },
    });
    await expect(methods.listActiveAgentQueuedTurns(input)).resolves.toEqual([
      expect.objectContaining({ afterStop: true }),
    ]);
    await expect(
      methods.claimNextAgentQueuedTurn(claimInput(turn.queuedTurnId)),
    ).resolves.toMatchObject({ outcome: 'acquired', claim: { afterStop: true } });
    expect(await Turn.countDocuments()).toBe(1);
  });

  describe('turns sent after a stop', () => {
    const stopped = { code: 'PREDECESSOR_ABORTED', message: 'review this turn' };
    const RUN = START.getTime() - 5_000;
    const enqueue = async (clientRequestId: string, afterStop = false, run = RUN) =>
      (
        await methods.enqueueAgentQueuedTurn(
          enqueueInput({ clientRequestId, afterStop, expectedPredecessorCreatedAt: run }),
        )
      ).turn.queuedTurnId;
    const claim = (id: string, abortedRunCreatedAt?: number) =>
      methods.claimNextAgentQueuedTurn(claimInput(id, { abortedRunCreatedAt }));
    const hold = async (id: string, failure = stopped) => {
      await expect(claim(id)).resolves.toMatchObject({ outcome: 'acquired' });
      await methods.releaseAgentQueuedTurn({
        ...claimInput(id),
        disposition: 'dead',
        settledAt: START,
        failure,
      });
    };
    const pending = () =>
      methods.hasPendingAgentQueuedTurn({
        userId: user.toString(),
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        now: START,
      });
    const statuses = async () =>
      (await Turn.find().sort({ sequence: 1 }).lean()).map((turn) => turn.status);

    it('go past the ones that stop holds, which all stay for their sender', async () => {
      const [first, second] = [await enqueue('first'), await enqueue('second')];
      const [next, last] = [await enqueue('next', true), await enqueue('last', true)];
      await expect(claim(next)).resolves.toEqual({ outcome: 'blocked', claim: null });
      expect(await statuses()).toEqual(['queued', 'queued', 'queued', 'queued']);

      await hold(first);
      await expect(claim(second)).resolves.toEqual({ outcome: 'blocked', claim: null });
      await expect(pending()).resolves.toBe(true);
      await expect(claim(last)).resolves.toEqual({ outcome: 'blocked', claim: null });
      await expect(claim(next)).resolves.toMatchObject({
        outcome: 'acquired',
        claim: { clientRequestId: 'next' },
      });
      expect(await statuses()).toEqual(['dead', 'dead', 'claimed', 'queued']);
      const held = await Turn.findById(second).lean();
      expect(held?.terminalReceipt).toMatchObject({
        outcome: 'dead',
        failure: { code: 'PREDECESSOR_ABORTED' },
      });
      expect(held).not.toHaveProperty('activeSlot');
    });

    it('settle the ones before them as soon as the run is known to be stopped', async () => {
      const [first, next] = [await enqueue('first'), await enqueue('next', true)];
      await expect(claim(next, RUN - 1)).resolves.toEqual({ outcome: 'blocked', claim: null });
      expect(await statuses()).toEqual(['queued', 'queued']);

      await expect(claim(next, RUN)).resolves.toMatchObject({ outcome: 'acquired' });
      expect(await statuses()).toEqual(['dead', 'claimed']);
      await expect(claim(first)).resolves.toEqual({ outcome: 'missing', claim: null });
    });

    it('leave the ones before them alone while only an earlier stop held one', async () => {
      await hold(await enqueue('old'));
      const run = START.getTime() + 1;
      const before = await enqueue('before', false, run);
      const next = await enqueue('next', true, run);
      await expect(claim(next)).resolves.toEqual({ outcome: 'blocked', claim: null });
      await expect(pending()).resolves.toBe(false);
      expect(await statuses()).toEqual(['dead', 'queued', 'queued']);

      await expect(claim(next, run)).resolves.toMatchObject({ outcome: 'acquired' });
      expect((await Turn.findById(before).lean())?.status).toBe('dead');
    });

    it('wait for a turn that was sent to interrupt', async () => {
      const { turn } = await methods.enqueueAgentQueuedTurn(
        enqueueInput({ clientRequestId: 'interrupt', priority: true }),
      );
      const next = await enqueue('next', true);
      await expect(claim(next, RUN)).resolves.toEqual({ outcome: 'blocked', claim: null });
      await expect(claim(turn.queuedTurnId)).resolves.toMatchObject({ outcome: 'acquired' });
    });

    it('still wait behind one held for another reason', async () => {
      const first = await enqueue('first');
      const next = await enqueue('next', true);
      await hold(first, { code: 'PREDECESSOR_FAILED', message: 'review this turn' });
      await expect(claim(next)).resolves.toEqual({ outcome: 'blocked', claim: null });
      await expect(pending()).resolves.toBe(false);
    });
  });

  it('keeps the original encrypted session private to the active admission across retries', async () => {
    const input = enqueueInput({ openidSession: 'original' });
    const { turn } = await methods.enqueueAgentQueuedTurn(input);
    expect(turn).not.toHaveProperty('openidSession');
    await expect(
      methods.enqueueAgentQueuedTurn({ ...input, openidSession: 'retry' }),
    ).resolves.toMatchObject({ replayed: true });
    const claim = claimInput(turn.queuedTurnId);
    const delivery = { ...claim, deliveryKey: 'admission' };
    const scope = { ...claim, userId: user.toString(), admissionId: delivery.deliveryKey };
    await methods.reserveAgentQueuedTurnDelivery(delivery);
    await methods.markQueuedTurnScheduled({ ...delivery, scheduledAt: START });
    await methods.claimNextAgentQueuedTurn(claim);
    await expect(methods.getQueuedOpenIDSession(scope)).resolves.toBeNull();
    await methods.beginAgentQueuedTurnAdmission({ ...scope, startedAt: START });
    await expect(methods.getQueuedOpenIDSession(scope)).resolves.toEqual({
      openidSession: 'original',
      clientRequestId: input.clientRequestId,
    });
    for (const change of [
      { claimId: 'stale' },
      { tenantId: 'other' },
      { userId: new mongoose.Types.ObjectId().toString() },
    ]) {
      await expect(methods.getQueuedOpenIDSession({ ...scope, ...change })).resolves.toBeNull();
    }
  });

  it('preserves previews through durable admission, list, refetch, and mixed-version replay', async () => {
    const textPreview = ` \n${'x'.repeat(MAX_FILE_TEXT_PREVIEW_LENGTH - 5)}\t \n`;
    const files = [
      { file_id: 'paste-1', type: 'text/plain', llmDeliveryPath: 'text' as const, textPreview },
    ];
    const input = enqueueInput({ files, expectedPredecessorCreatedAt: 42 });
    const first = await methods.enqueueAgentQueuedTurn(input);
    expect(first.turn.files).toEqual(files);
    expect((await Turn.findById(first.turn.queuedTurnId).lean())?.files).toEqual(files);

    const reloaded = createAgentQueuedTurnMethods(mongoose);
    await expect(reloaded.listActiveAgentQueuedTurns(input)).resolves.toEqual([
      expect.objectContaining({ files }),
    ]);
    await expect(reloaded.listAgentQueuedTurnReceipts(input)).resolves.toEqual([
      expect.objectContaining({ files }),
    ]);
    await expect(reloaded.getAgentQueuedTurnByClientRequestId(input)).resolves.toMatchObject({
      files,
    });
    for (const file of [
      { file_id: 'paste-1', type: 'text/plain' },
      { ...files[0], textPreview: 'different preview', llmDeliveryPath: 'none' as const },
    ]) {
      await expect(
        reloaded.enqueueAgentQueuedTurn({ ...input, files: [file] }),
      ).resolves.toMatchObject({
        replayed: true,
        turn: { queuedTurnId: first.turn.queuedTurnId, files },
      });
    }

    const claim = claimInput(first.turn.queuedTurnId);
    await reloaded.reserveAgentQueuedTurnDelivery({ ...claim, deliveryKey: 'preview-admission' });
    await reloaded.markQueuedTurnScheduled({
      ...claim,
      deliveryKey: 'preview-admission',
      scheduledAt: START,
    });
    await expect(reloaded.claimNextAgentQueuedTurn(claim)).resolves.toMatchObject({
      outcome: 'acquired',
      claim: { files },
    });
    await expect(
      reloaded.beginAgentQueuedTurnAdmission({
        ...claim,
        admissionId: 'preview-admission',
        startedAt: START,
      }),
    ).resolves.toMatchObject({ outcome: 'started', turn: { files } });
    await expect(
      reloaded.markAgentQueuedTurnAdmitted({
        ...claim,
        admissionId: 'preview-admission',
        admissionMode: 'ordinary',
        generationCreatedAt: 43,
        effectivePredecessorCreatedAt: 42,
        lineagePredecessorId: rootLineageId(),
        settledAt: START,
      }),
    ).resolves.toMatchObject({ outcome: 'admitted', turn: { files } });

    const terminalReader = createAgentQueuedTurnMethods(mongoose);
    await expect(terminalReader.getAgentQueuedTurnByClientRequestId(input)).resolves.toMatchObject({
      status: 'admitted',
      files,
    });
    await expect(
      terminalReader.listAgentQueuedTurnReceipts({
        ...input,
        clientRequestIds: [input.clientRequestId],
      }),
    ).resolves.toEqual([expect.objectContaining({ status: 'admitted', files })]);
    await expect(
      terminalReader.enqueueAgentQueuedTurn({
        ...input,
        files: [{ ...files[0], textPreview: 'new snippet after reload' }],
      }),
    ).resolves.toMatchObject({ replayed: true, turn: { status: 'admitted', files } });
    expect(await Turn.countDocuments()).toBe(1);
  });

  it('rejects oversized previews in normalization and the Mongo file-ref schema', async () => {
    const files = [
      { file_id: 'paste-1', textPreview: 'x'.repeat(MAX_FILE_TEXT_PREVIEW_LENGTH + 1) },
    ];
    await expect(methods.enqueueAgentQueuedTurn(enqueueInput({ files }))).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(await Turn.countDocuments()).toBe(0);
    expect(await Sequence.countDocuments()).toBe(0);

    const document = new Turn({
      ...enqueueInput({ files }),
      fingerprint: 'x'.repeat(43),
      laneId: 'lane-1',
    });
    await expect(document.validate()).rejects.toMatchObject({
      errors: { 'files.0.textPreview': expect.objectContaining({ kind: 'maxlength' }) },
    });
    document.files![0].textPreview = 'x'.repeat(MAX_FILE_TEXT_PREVIEW_LENGTH);
    await expect(document.validate()).resolves.toBeUndefined();
  });

  it('refuses an unfenced approval snapshot before inserting a row', async () => {
    await expect(
      methods.enqueueAgentQueuedTurn(enqueueInput({ codeApprovalMode: 'ask' })),
    ).rejects.toThrow('versioned delivery reservation');
    expect(await Turn.countDocuments()).toBe(0);
  });

  it('keeps the selected approval mode on queued, claimed, and retried turns', async () => {
    const sentAt = new Date(START.getTime() - 5_000);
    const input = enqueueInput({
      codeApprovalMode: 'fullAccess',
      codeApprovalModeSentAt: sentAt,
      reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      deliveryReservation: { queuedTurnId: '507f191e810c19729de860ea', deliveryKey: 'v2-key' },
    });
    const first = await methods.enqueueAgentQueuedTurn(input);
    expect(first.turn.codeApprovalMode).toBe('fullAccess');
    expect(first.turn.reasoningOverride).toEqual({
      key: 'reasoning_effort',
      value: ReasoningEffort.high,
    });
    expect(first.turn).toMatchObject({ deliveryKey: 'v2-key', deliveryState: 'publishing' });
    const scope = {
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
    };
    await expect(
      methods.reserveAgentQueuedTurnDelivery({ ...scope, deliveryKey: 'legacy-v1-key' }),
    ).resolves.toMatchObject({ outcome: 'conflict' });
    await expect(
      methods.reserveAgentQueuedTurnDelivery({ ...scope, deliveryKey: 'v2-key' }),
    ).resolves.toMatchObject({ outcome: 'already_reserved' });

    expect((await methods.enqueueAgentQueuedTurn(input)).replayed).toBe(true);
    const later = { ...input, codeApprovalModeSentAt: START };
    expect((await methods.enqueueAgentQueuedTurn(later)).replayed).toBe(true);
    await expect(
      methods.enqueueAgentQueuedTurn({ ...input, codeApprovalMode: 'ask' }),
    ).rejects.toBeInstanceOf(AgentQueuedTurnConflictError);
    await expect(
      methods.enqueueAgentQueuedTurn({
        ...input,
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.low },
      }),
    ).rejects.toBeInstanceOf(AgentQueuedTurnConflictError);
    const claimed = await methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId));
    expect(claimed.outcome).toBe('acquired');
    if (claimed.outcome === 'acquired') {
      expect(claimed.claim).toMatchObject({
        codeApprovalMode: 'fullAccess',
        codeApprovalModeSentAt: sentAt,
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      });
    }
    const listed = await methods.listActiveAgentQueuedTurns({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
    });
    expect(listed[0]?.codeApprovalMode).toBe('fullAccess');
  });

  it('keeps old queued turns without a mode and rejects an upgraded same-id replay', async () => {
    const input = enqueueInput();
    const created = await methods.enqueueAgentQueuedTurn(input);
    expect(created.turn.codeApprovalMode).toBeUndefined();
    expect((await methods.enqueueAgentQueuedTurn(input)).replayed).toBe(true);
    await expect(
      methods.enqueueAgentQueuedTurn({
        ...input,
        codeApprovalMode: 'fullAccess',
        deliveryReservation: { queuedTurnId: '507f191e810c19729de860ea', deliveryKey: 'v2-key' },
      }),
    ).rejects.toBeInstanceOf(AgentQueuedTurnConflictError);
  });

  it('looks up terminal receipts by owner-scoped request identity', async () => {
    const created = await methods.enqueueAgentQueuedTurn(enqueueInput());

    await expect(
      methods.getAgentQueuedTurnByClientRequestId({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        clientRequestId: created.turn.clientRequestId,
      }),
    ).resolves.toMatchObject({ queuedTurnId: created.turn.queuedTurnId });
    await expect(
      methods.getAgentQueuedTurnByClientRequestId({
        user,
        tenantId: 'tenant-1',
        conversationId: 'another-conversation',
        clientRequestId: created.turn.clientRequestId,
      }),
    ).resolves.toBeNull();
  });

  it('allocates monotonic conversation sequences under concurrent enqueue', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        methods.enqueueAgentQueuedTurn(
          enqueueInput({
            clientRequestId: `concurrent-${index}`,
            text: `turn ${index}`,
          }),
        ),
      ),
    );

    const sequences = results.map(({ turn }) => turn.sequence).sort((a, b) => a - b);
    expect(new Set(sequences).size).toBe(8);
    expect(sequences.every((value, index) => index === 0 || value > sequences[index - 1])).toBe(
      true,
    );
  });

  it('blocks claims behind a visible reservation and repairs it oldest-first', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'visible-first' }),
    );
    const lane = await Sequence.findOne({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
    }).lean();
    if (lane?.laneId == null) {
      throw new Error('Expected a durable queued-turn lane');
    }
    await Turn.create({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      parentMessageId: 'parent-1',
      clientRequestId: 'interrupted-reservation',
      fingerprint: 'x'.repeat(43),
      laneId: lane.laneId,
      activeSlot: ((first.turn.activeSlot ?? 0) + 1) % 100,
      status: 'reserving',
      priority: false,
      text: 'repair me',
      attempts: 0,
      availableAt: START,
      deliveryState: 'pending',
    });

    await expect(
      methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId)),
    ).resolves.toMatchObject({ outcome: 'blocked' });
    await methods.findQueuedTurnsNeedingDelivery();
    await expect(
      methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId)),
    ).resolves.toMatchObject({ outcome: 'acquired' });
    await expect(
      Turn.findOne({ clientRequestId: 'interrupted-reservation' }).lean(),
    ).resolves.toMatchObject({ status: 'queued', sequence: expect.any(Number) });
  });

  it('reports reservation-only recovery activity when deleted lanes yield no deliveries', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'lost-lane-first' }),
    );
    const second = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'lost-lane-second' }),
    );
    await Turn.updateMany(
      { _id: { $in: [first.turn.queuedTurnId, second.turn.queuedTurnId] } },
      {
        $set: { status: 'reserving' },
        $unset: { sequence: 1 },
      },
    );
    await Sequence.deleteMany({});
    for (let i = 0; i < 2; i++) {
      const activity = { found: false };
      expect(await methods.findQueuedTurnsNeedingDelivery(1, activity)).toEqual([]);
      expect(activity.found).toBe(true);
    }
    const empty = { found: false };
    expect(await methods.findQueuedTurnsNeedingDelivery(1, empty)).toEqual([]);
    expect(empty.found).toBe(false);
  });

  it('resolves a replay that reads the reservation before its writer publishes it', async () => {
    const input = enqueueInput();
    let inserted!: () => void;
    let resume!: () => void;
    const visible = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const insert = Turn.collection.insertOne.bind(Turn.collection);
    const writer = jest
      .spyOn(Turn.collection, 'insertOne')
      .mockImplementationOnce(async (...args) => {
        const result = await insert(...args);
        inserted();
        await paused;
        return result;
      });
    const first = methods.enqueueAgentQueuedTurn(input);
    await visible;
    const find = Turn.collection.findOne.bind(Turn.collection);
    const reader = jest
      .spyOn(Turn.collection, 'findOne')
      .mockImplementationOnce(async (...args) => {
        const row = await find(...args);
        resume();
        return row;
      });
    try {
      const [saved, receipt] = await Promise.all([
        first,
        methods.getAgentQueuedTurnByClientRequestId(input),
      ]);
      expect(receipt).toMatchObject({ queuedTurnId: saved.turn.queuedTurnId, status: 'queued' });
    } finally {
      resume();
      writer.mockRestore();
      reader.mockRestore();
      await first;
    }
  });

  it('caps each conversation at 100 active turns while preserving exact replay', async () => {
    const inputs = Array.from({ length: 101 }, (_, index) =>
      enqueueInput({ clientRequestId: `capacity-${index}`, text: `turn ${index}` }),
    );
    const results = await Promise.allSettled(
      inputs.map((input) => methods.enqueueAgentQueuedTurn(input)),
    );

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(100);
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(AgentQueuedTurnCapacityError);

    const first = results.find(
      (
        result,
      ): result is PromiseFulfilledResult<
        Awaited<ReturnType<typeof methods.enqueueAgentQueuedTurn>>
      > => result.status === 'fulfilled',
    );
    if (first == null) {
      throw new Error('Expected one successful enqueue');
    }
    const replayInput = inputs.find(
      (input) => input.clientRequestId === first.value.turn.clientRequestId,
    );
    if (replayInput == null) {
      throw new Error('Expected the matching replay input');
    }
    await expect(methods.enqueueAgentQueuedTurn(replayInput)).resolves.toMatchObject({
      replayed: true,
      turn: { queuedTurnId: first.value.turn.queuedTurnId },
    });
    expect(await methods.listActiveAgentQueuedTurns(enqueueInput())).toHaveLength(100);
  });

  it('reuses a terminalized active slot and isolates capacity by owner scope', async () => {
    const queued = await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        methods.enqueueAgentQueuedTurn(
          enqueueInput({ clientRequestId: `slot-${index}`, text: `turn ${index}` }),
        ),
      ),
    );
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued[0].turn.queuedTurnId,
        settledAt: START,
      }),
    ).resolves.toMatchObject({ outcome: 'cancelled' });
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ clientRequestId: 'reused-slot', text: 'replacement' }),
      ),
    ).resolves.toMatchObject({ replayed: false, turn: { status: 'queued' } });
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ clientRequestId: 'capacity-overflow', text: 'overflow' }),
      ),
    ).rejects.toBeInstanceOf(AgentQueuedTurnCapacityError);

    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({
          conversationId: 'conversation-2',
          clientRequestId: 'other-conversation',
        }),
      ),
    ).resolves.toMatchObject({ replayed: false });
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ tenantId: 'tenant-2', clientRequestId: 'other-tenant' }),
      ),
    ).resolves.toMatchObject({ replayed: false });
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ user: new mongoose.Types.ObjectId(), clientRequestId: 'other-user' }),
      ),
    ).resolves.toMatchObject({ replayed: false });
  });

  it('keeps untenant records in the untenant owner scope', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ tenantId: undefined, clientRequestId: 'untenant' }),
    );

    expect(queued.turn.tenantId).toBeUndefined();
    await expect(
      methods.listActiveAgentQueuedTurns({
        user,
        conversationId: 'conversation-1',
      }),
    ).resolves.toMatchObject([{ queuedTurnId: queued.turn.queuedTurnId }]);
    await expect(
      methods.listActiveAgentQueuedTurns({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
      }),
    ).resolves.toEqual([]);
  });

  it('lists and claims priority then FIFO without skipping the expected head', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'first', text: 'first' }),
    );
    const second = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'second', text: 'second' }),
    );
    const priority = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'priority',
        text: 'priority',
        priority: true,
      }),
    );

    const active = await methods.listActiveAgentQueuedTurns(enqueueInput());
    expect(active.map((turn) => turn.clientRequestId)).toEqual(['priority', 'first', 'second']);
    await expect(
      methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId)),
    ).resolves.toEqual({
      outcome: 'blocked',
      claim: null,
    });

    const acquired = await methods.claimNextAgentQueuedTurn(claimInput(priority.turn.queuedTurnId));
    expect(acquired).toMatchObject({
      outcome: 'acquired',
      claim: { queuedTurnId: priority.turn.queuedTurnId, attempts: 1 },
    });
    const replayed = await methods.claimNextAgentQueuedTurn(claimInput(priority.turn.queuedTurnId));
    expect(replayed).toMatchObject({
      outcome: 'replayed',
      claim: { queuedTurnId: priority.turn.queuedTurnId, attempts: 1 },
    });
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(second.turn.queuedTurnId, {
          claimId: 'other',
          claimBy: 'worker-2',
        }),
      ),
    ).resolves.toEqual({ outcome: 'blocked', claim: null });
  });

  it('serializes competing claims across independent method instances', async () => {
    const normal = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'concurrent-claim-normal' }),
    );
    const priority = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'concurrent-claim-priority', priority: true }),
    );
    const otherReplica = createAgentQueuedTurnMethods(mongoose);

    const [normalResult, priorityResult] = await Promise.all([
      methods.claimNextAgentQueuedTurn(
        claimInput(normal.turn.queuedTurnId, { claimId: 'normal-claim' }),
      ),
      otherReplica.claimNextAgentQueuedTurn(
        claimInput(priority.turn.queuedTurnId, {
          claimId: 'priority-claim',
          claimBy: 'worker-2',
        }),
      ),
    ]);

    expect(normalResult).toEqual({ outcome: 'blocked', claim: null });
    expect(priorityResult).toMatchObject({
      outcome: 'acquired',
      claim: { queuedTurnId: priority.turn.queuedTurnId },
    });
    await expect(Turn.countDocuments({ status: 'claimed' })).resolves.toBe(1);
  });

  it('keeps priority work behind an existing admission-order claim', async () => {
    const normal = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'claimed-before-priority' }),
    );
    const normalClaim = claimInput(normal.turn.queuedTurnId, { claimId: 'normal-owner' });
    await expect(methods.claimNextAgentQueuedTurn(normalClaim)).resolves.toMatchObject({
      outcome: 'acquired',
    });
    const priority = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'priority-after-claim', priority: true }),
    );
    const otherReplica = createAgentQueuedTurnMethods(mongoose);

    await expect(
      otherReplica.claimNextAgentQueuedTurn(
        claimInput(priority.turn.queuedTurnId, {
          claimId: 'priority-owner',
          claimBy: 'worker-2',
        }),
      ),
    ).resolves.toEqual({ outcome: 'blocked', claim: null });

    await methods.releaseAgentQueuedTurn({
      ...normalClaim,
      disposition: 'dead',
      settledAt: START,
      failure: { code: 'TEST_SETTLED', message: 'Release the lane reservation' },
    });
    await expect(
      otherReplica.claimNextAgentQueuedTurn(
        claimInput(priority.turn.queuedTurnId, {
          claimId: 'priority-owner',
          claimBy: 'worker-2',
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'acquired' });
  });

  it('keeps one durable admission owner after the lane-writer lease is stolen', async () => {
    const normal = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'durable-owner-normal' }),
    );
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(normal.turn.queuedTurnId, {
          claimId: 'durable-owner',
          leaseUntil: new Date(START.getTime() + 1),
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'acquired' });
    const priority = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'durable-owner-priority', priority: true }),
    );

    await Sequence.updateOne(
      { user, tenantId: 'tenant-1', conversationId: 'conversation-1' },
      {
        $set: {
          writerId: 'stolen-writer',
          writerUntil: new Date(START.getTime() + 60_000),
        },
      },
    );
    const otherReplica = createAgentQueuedTurnMethods(mongoose);
    await expect(
      otherReplica.claimNextAgentQueuedTurn(
        claimInput(priority.turn.queuedTurnId, {
          claimId: 'priority-after-stolen-writer',
          claimBy: 'worker-2',
          now: new Date(START.getTime() + 2),
          leaseUntil: LATER,
        }),
      ),
    ).resolves.toEqual({ outcome: 'blocked', claim: null });
    await expect(Turn.countDocuments({ admissionSlot: true })).resolves.toBe(1);
  });

  it('rejects a pre-slot replica claim through the legacy-written status shell', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'cross-version-first' }),
    );
    const second = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'cross-version-second', priority: true }),
    );
    await Turn.updateOne(
      { _id: first.turn.queuedTurnId },
      {
        $set: {
          status: 'claimed',
          admissionSlot: true,
          claimId: 'new-replica-claim',
          claimBy: 'new-replica',
          claimUntil: LATER,
        },
      },
    );

    await expect(
      Turn.updateOne(
        { _id: second.turn.queuedTurnId },
        {
          $set: {
            status: 'claimed',
            claimId: 'legacy-replica-claim',
            claimBy: 'legacy-replica',
            claimUntil: LATER,
          },
        },
      ),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('retires and fail-closes duplicate pre-fence admission lanes before index creation', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'duplicate-admission-first' }),
    );
    const second = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'duplicate-admission-second' }),
    );
    const third = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        conversationId: 'conversation-2',
        clientRequestId: 'duplicate-claim-first',
      }),
    );
    const fourth = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        conversationId: 'conversation-2',
        clientRequestId: 'duplicate-claim-second',
      }),
    );
    await Turn.collection.dropIndex('agent_queued_turn_claim_lane');
    await Turn.collection.dropIndex('agent_queued_turn_admission_started_lane');
    for (const [turn, deliveryKey, status] of [
      [first, 'legacy-duplicate-first', 'dead'],
      [second, 'legacy-duplicate-second', 'claimed'],
    ] as const) {
      await Turn.updateOne(
        { _id: turn.turn.queuedTurnId },
        {
          $set: {
            status,
            deliveryKey,
            deliveryState: 'published',
            admissionId: deliveryKey,
            admissionStartedAt: START,
            ...(status === 'dead' && {
              terminalReceipt: {
                outcome: 'dead',
                settledAt: START,
                failure: {
                  code: 'ADMISSION_INDETERMINATE',
                  message: 'Legacy admission owner disappeared',
                },
              },
            }),
          },
        },
      );
    }
    for (const [turn, deliveryKey] of [
      [third, 'legacy-claim-first'],
      [fourth, 'legacy-claim-second'],
    ] as const) {
      await Turn.updateOne(
        { _id: turn.turn.queuedTurnId },
        {
          $set: {
            status: 'claimed',
            deliveryKey,
            deliveryState: 'published',
            claimId: deliveryKey,
            claimBy: 'legacy-worker',
            claimUntil: LATER,
          },
        },
      );
    }

    await expect(methods.ensureAgentQueuedTurnIndexes()).resolves.toBeUndefined();
    await expect(
      Sequence.findOne({ user, tenantId: 'tenant-1', conversationId: 'conversation-1' }).lean(),
    ).resolves.toMatchObject({ retiredAt: expect.any(Date) });
    await expect(
      Sequence.findOne({ user, tenantId: 'tenant-1', conversationId: 'conversation-2' }).lean(),
    ).resolves.toMatchObject({ retiredAt: expect.any(Date) });
    await expect(
      Turn.find({
        _id: {
          $in: [
            first.turn.queuedTurnId,
            second.turn.queuedTurnId,
            third.turn.queuedTurnId,
            fourth.turn.queuedTurnId,
          ],
        },
      })
        .sort({ sequence: 1 })
        .lean(),
    ).resolves.toMatchObject([
      {
        status: 'dead',
        terminalReceipt: {
          failure: { code: 'QUEUED_TURN_ADMISSION_ORDER_UNAVAILABLE' },
        },
      },
      {
        status: 'dead',
        terminalReceipt: {
          failure: { code: 'QUEUED_TURN_ADMISSION_ORDER_UNAVAILABLE' },
        },
      },
      {
        status: 'dead',
        terminalReceipt: {
          failure: { code: 'QUEUED_TURN_ADMISSION_ORDER_UNAVAILABLE' },
        },
      },
      {
        status: 'dead',
        terminalReceipt: {
          failure: { code: 'QUEUED_TURN_ADMISSION_ORDER_UNAVAILABLE' },
        },
      },
    ]);
    await expect(Turn.countDocuments({ admissionStartedAt: { $exists: true } })).resolves.toBe(0);
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ clientRequestId: 'duplicate-admission-follow-up' }),
      ),
    ).rejects.toBeInstanceOf(AgentQueuedTurnLaneRetiredError);
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({
          conversationId: 'conversation-2',
          clientRequestId: 'duplicate-claim-follow-up',
        }),
      ),
    ).rejects.toBeInstanceOf(AgentQueuedTurnLaneRetiredError);
    await expect(Turn.collection.indexExists('agent_queued_turn_claim_lane')).resolves.toBe(true);
    await expect(
      Turn.collection.indexExists('agent_queued_turn_admission_started_lane'),
    ).resolves.toBe(true);
  });

  it('reclaims an expired exact lease but never replays a different claim identity', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(enqueueInput());
    const first = await methods.claimNextAgentQueuedTurn(
      claimInput(queued.turn.queuedTurnId, {
        now: START,
        leaseUntil: new Date(START.getTime() + 1),
      }),
    );
    expect(first.outcome).toBe('acquired');
    const priority = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'priority-after-expired-claim', priority: true }),
    );

    const reclaimed = await methods.claimNextAgentQueuedTurn(
      claimInput(queued.turn.queuedTurnId, {
        claimId: 'claim-2',
        claimBy: 'worker-2',
        now: new Date(START.getTime() + 2),
        leaseUntil: LATER,
      }),
    );
    expect(reclaimed).toMatchObject({
      outcome: 'acquired',
      claim: { attempts: 2 },
    });
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(priority.turn.queuedTurnId, {
          claimId: 'priority-claim',
          claimBy: 'worker-3',
          now: new Date(START.getTime() + 2),
          leaseUntil: LATER,
        }),
      ),
    ).resolves.toEqual({ outcome: 'blocked', claim: null });
  });

  it('repairs delivery scheduling idempotently and leaves unscheduled replays discoverable', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(enqueueInput());
    expect(await methods.findQueuedTurnsNeedingDelivery()).toMatchObject([
      { queuedTurnId: queued.turn.queuedTurnId },
    ]);
    const replay = await methods.enqueueAgentQueuedTurn(enqueueInput());
    expect(replay.replayed).toBe(true);
    expect(replay.turn).not.toHaveProperty('scheduledAt');

    await expect(
      methods.reserveAgentQueuedTurnDelivery({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-1',
      }),
    ).resolves.toMatchObject({ outcome: 'reserved' });
    const scheduled = await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-1',
      scheduledAt: START,
    });
    expect(scheduled).toMatchObject({
      outcome: 'scheduled',
      turn: { deliveryKey: 'delivery-1', scheduledAt: START },
    });
    await expect(
      methods.reserveAgentQueuedTurnDelivery({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-1',
      }),
    ).resolves.toMatchObject({ outcome: 'already_reserved' });
    await expect(
      methods.markQueuedTurnScheduled({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-1',
      }),
    ).resolves.toMatchObject({ outcome: 'already_scheduled' });
    await expect(
      methods.reserveAgentQueuedTurnDelivery({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-2',
      }),
    ).resolves.toMatchObject({ outcome: 'conflict' });
    await expect(
      methods.markQueuedTurnScheduled({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-2',
      }),
    ).resolves.toMatchObject({ outcome: 'conflict' });
    expect(await methods.findQueuedTurnsNeedingDelivery()).toEqual([]);
  });

  it('acknowledges a reserved delivery after a worker claims the queue row', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-fast',
    });
    await methods.claimNextAgentQueuedTurn(claimInput(queued.turn.queuedTurnId));

    await expect(
      methods.markQueuedTurnScheduled({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-fast',
        scheduledAt: START,
      }),
    ).resolves.toMatchObject({
      outcome: 'scheduled',
      turn: { status: 'claimed', deliveryKey: 'delivery-fast', scheduledAt: START },
    });
  });

  it('holds a turn whose predecessor is claimed and fails while it looks for the head', async () => {
    const first = await methods.enqueueAgentQueuedTurn(enqueueInput());
    const second = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'client-2' }),
    );
    const firstClaim = claimInput(first.turn.queuedTurnId);
    const failFirst = () =>
      methods.releaseAgentQueuedTurn({
        ...firstClaim,
        disposition: 'dead',
        settledAt: START,
        failure: { code: 'PREDECESSOR_FAILED', message: 'The preceding generation failed.' },
      });
    const findOne = Turn.findOne.bind(Turn);
    const spy = jest.spyOn(Turn, 'findOne').mockImplementation((...args) => {
      const query = findOne(...args);
      if (!JSON.stringify(args[0]).includes('"$in"')) {
        return query;
      }
      /** The predecessor is claimed as the head is read, and has failed once it was. */
      const exec = query.exec.bind(query);
      query.exec = async () => {
        spy.mockRestore();
        await methods.claimNextAgentQueuedTurn(firstClaim);
        const head = await exec();
        await failFirst();
        return head;
      };
      return query;
    });

    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(second.turn.queuedTurnId, { claimId: 'claim-2' }),
      ),
    ).resolves.toEqual({ outcome: 'blocked', claim: null });
    await expect(Turn.findById(first.turn.queuedTurnId).lean()).resolves.toMatchObject({
      status: 'dead',
    });
    await expect(Turn.findById(second.turn.queuedTurnId).lean()).resolves.toMatchObject({
      status: 'queued',
    });
  });

  it('tells when a turn was last taken out of the queue to be sent at once', async () => {
    const scope = { user, tenantId: 'tenant-1', conversationId: 'conversation-1' };
    const cancel = async (clientRequestId: string, settledAt: Date, resend?: boolean) => {
      const { turn } = await methods.enqueueAgentQueuedTurn(enqueueInput({ clientRequestId }));
      await methods.cancelAgentQueuedTurn({
        ...scope,
        queuedTurnId: turn.queuedTurnId,
        settledAt,
        resend,
      });
    };

    await cancel('removed', LATER);
    await expect(methods.getAgentQueuedTurnResentAt(scope)).resolves.toBeNull();

    await cancel('sent-first', START, true);
    await cancel('sent-last', LATER, true);
    await expect(methods.getAgentQueuedTurnResentAt(scope)).resolves.toEqual(LATER);
    await expect(
      methods.getAgentQueuedTurnResentAt({ ...scope, conversationId: 'conversation-2' }),
    ).resolves.toBeNull();
  });

  it('cancels claimed work until its admission fence starts', async () => {
    const cancellable = await methods.enqueueAgentQueuedTurn(enqueueInput());
    const cancelled = await methods.cancelAgentQueuedTurn({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: cancellable.turn.queuedTurnId,
      settledAt: START,
    });
    expect(cancelled).toMatchObject({
      outcome: 'cancelled',
      turn: { status: 'cancelled' },
    });
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: cancellable.turn.queuedTurnId,
      }),
    ).resolves.toMatchObject({ outcome: 'already_cancelled' });
    await expect(
      methods.claimNextAgentQueuedTurn(claimInput(cancellable.turn.queuedTurnId)),
    ).resolves.toEqual({ outcome: 'missing', claim: null });

    const claimed = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'claimed', text: 'claimed' }),
    );
    await methods.claimNextAgentQueuedTurn(claimInput(claimed.turn.queuedTurnId));
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: claimed.turn.queuedTurnId,
      }),
    ).resolves.toMatchObject({ outcome: 'cancelled', turn: { status: 'cancelled' } });

    const admitting = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'admitting', text: 'admitting' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: admitting.turn.queuedTurnId,
      deliveryKey: 'admission-cancel',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: admitting.turn.queuedTurnId,
      deliveryKey: 'admission-cancel',
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(claimInput(admitting.turn.queuedTurnId));
    await methods.beginAgentQueuedTurnAdmission({
      ...claimInput(admitting.turn.queuedTurnId),
      admissionId: 'admission-cancel',
      startedAt: START,
    });
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: admitting.turn.queuedTurnId,
      }),
    ).resolves.toMatchObject({ outcome: 'not_cancellable' });
  });

  it('keeps the published receipt when scheduling finishes during cancellation', async () => {
    const { turn } = await methods.enqueueAgentQueuedTurn(enqueueInput());
    const delivery = {
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: turn.queuedTurnId,
      deliveryKey: 'cancel-race',
    };
    await methods.reserveAgentQueuedTurnDelivery(delivery);
    const write = Turn.collection.findOneAndUpdate.bind(Turn.collection);
    const pending = jest
      .spyOn(Turn.collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        const row = await write(...args);
        await methods.markQueuedTurnScheduled({ ...delivery, scheduledAt: START });
        return row;
      });
    try {
      await methods.cancelAgentQueuedTurn(delivery);
    } finally {
      pending.mockRestore();
    }
    const receipt = { status: 'cancelled', deliveryState: 'published', scheduledAt: START };
    expect(await Turn.findById(turn.queuedTurnId).lean()).toMatchObject(receipt);

    // A retry also repairs the inconsistent receipt left by an earlier writer.
    for (const change of [
      { $set: { deliveryState: 'publishing' } },
      { $unset: { deliveryState: 1 } },
      { $set: { deliveryState: null } },
    ]) {
      await Turn.updateOne({ _id: turn.queuedTurnId }, change);
      await expect(
        methods.markQueuedTurnScheduled({ ...delivery, scheduledAt: LATER }),
      ).resolves.toMatchObject({ outcome: 'already_scheduled', turn: receipt });
      expect(await Turn.findById(turn.queuedTurnId).lean()).toMatchObject(receipt);
      expect(await methods.findQueuedTurnsNeedingDelivery()).toEqual([]);
    }
  });

  it('says that a message waits, and lets it be cancelled between two tries', async () => {
    const { turn } = await methods.enqueueAgentQueuedTurn(enqueueInput());
    const scope = {
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: turn.queuedTurnId,
    };
    const delivery = { ...scope, deliveryKey: 'admission-wait' };
    await methods.reserveAgentQueuedTurnDelivery(delivery);
    await methods.markQueuedTurnScheduled({ ...delivery, scheduledAt: START });
    const attempt = async () => {
      await methods.claimNextAgentQueuedTurn(claimInput(turn.queuedTurnId));
      await methods.beginAgentQueuedTurnAdmission({
        ...claimInput(turn.queuedTurnId),
        admissionId: 'admission-wait',
        startedAt: START,
      });
    };
    const release = (waiting?: true) =>
      methods.releaseAgentQueuedTurn({
        ...claimInput(turn.queuedTurnId),
        disposition: 'retry',
        availableAt: START,
        ...(waiting && { waiting }),
      });

    await attempt();
    await expect(release(true)).resolves.toMatchObject({
      outcome: 'released',
      turn: { status: 'queued', waiting: true },
    });
    await attempt();
    const other = await release();
    expect(other).toMatchObject({ outcome: 'released', turn: { status: 'queued' } });
    expect(other.turn).not.toHaveProperty('waiting');
    await attempt();
    await release(true);
    await expect(
      methods.cancelAgentQueuedTurn({ ...scope, settledAt: START }),
    ).resolves.toMatchObject({ outcome: 'cancelled', turn: { status: 'cancelled' } });
  });

  it('retries, dead-letters, and admits only through the exact claim fence', async () => {
    const retry = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.claimNextAgentQueuedTurn(claimInput(retry.turn.queuedTurnId));
    await expect(
      methods.releaseAgentQueuedTurn({
        ...claimInput(retry.turn.queuedTurnId),
        disposition: 'retry',
        availableAt: LATER,
      }),
    ).resolves.toMatchObject({
      outcome: 'released',
      turn: { status: 'queued', availableAt: LATER },
    });

    const dead = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'dead', text: 'dead', priority: true }),
    );
    await methods.claimNextAgentQueuedTurn(claimInput(dead.turn.queuedTurnId));
    await expect(
      methods.releaseAgentQueuedTurn({
        ...claimInput(dead.turn.queuedTurnId),
        disposition: 'dead',
        settledAt: START,
        failure: { code: 'BROKEN', message: 'cannot continue' },
      }),
    ).resolves.toMatchObject({
      outcome: 'dead',
      turn: {
        status: 'dead',
        terminalReceipt: { outcome: 'dead', failure: { code: 'BROKEN' } },
      },
    });
    await methods.cancelAgentQueuedTurn({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: dead.turn.queuedTurnId,
      settledAt: START,
    });

    const admitted = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'admitted',
        text: 'admitted',
        priority: true,
        expectedPredecessorCreatedAt: 83,
      }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: admitted.turn.queuedTurnId,
      deliveryKey: 'admission-1',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: admitted.turn.queuedTurnId,
      deliveryKey: 'admission-1',
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(claimInput(admitted.turn.queuedTurnId));
    const admissionInput = {
      ...claimInput(admitted.turn.queuedTurnId),
      admissionId: 'admission-1',
      admissionMode: 'ordinary' as const,
      generationId: 'generation-1',
      generationCreatedAt: 84,
      userMessageId: 'admitted-user',
      responseMessageId: 'admitted-reply',
      effectivePredecessorCreatedAt: 83,
      lineagePredecessorId: rootLineageId(),
      settledAt: START,
    };
    await expect(
      methods.beginAgentQueuedTurnAdmission({
        ...claimInput(admitted.turn.queuedTurnId),
        admissionId: 'admission-1',
        startedAt: START,
      }),
    ).resolves.toMatchObject({
      outcome: 'started',
      turn: { admissionEffectivePredecessorCreatedAt: 83 },
    });
    await expect(methods.markAgentQueuedTurnAdmitted(admissionInput)).resolves.toMatchObject({
      outcome: 'admitted',
      turn: {
        status: 'admitted',
        deliveryState: 'published',
        terminalReceipt: {
          admissionId: 'admission-1',
          userMessageId: 'admitted-user',
          responseMessageId: 'admitted-reply',
          effectivePredecessorCreatedAt: 83,
        },
      },
    });
    await expect(
      methods.hasAgentQueuedTurnAdmissionReceipt({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: admitted.turn.queuedTurnId,
        admissionId: 'admission-1',
        generationId: 'generation-1',
        generationCreatedAt: 84,
        effectivePredecessorCreatedAt: 83,
      }),
    ).resolves.toBe(true);
    await expect(
      methods.hasAgentQueuedTurnAdmissionReceipt({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: admitted.turn.queuedTurnId,
        admissionId: 'admission-1',
        generationId: 'generation-1',
        generationCreatedAt: 85,
        effectivePredecessorCreatedAt: 83,
      }),
    ).resolves.toBe(false);
    await expect(
      methods.hasAgentQueuedTurnAdmissionReceipt({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: admitted.turn.queuedTurnId,
        admissionId: 'admission-1',
        generationId: 'generation-1',
        generationCreatedAt: 84,
        effectivePredecessorCreatedAt: 82,
      }),
    ).resolves.toBe(false);
    await expect(methods.markAgentQueuedTurnAdmitted(admissionInput)).resolves.toMatchObject({
      outcome: 'already_admitted',
    });
    await expect(
      methods.markAgentQueuedTurnAdmitted({
        ...admissionInput,
        admissionId: 'different',
      }),
    ).resolves.toMatchObject({ outcome: 'conflict' });
  });

  it('lists a dead receipt until the user dismisses it', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-dead',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-dead',
      scheduledAt: START,
    });
    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-dead',
        settledAt: START,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'could not admit turn' },
      }),
    ).resolves.toMatchObject({ outcome: 'dead' });

    await expect(
      methods.listAgentQueuedTurnReceipts({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
      }),
    ).resolves.toMatchObject([
      {
        queuedTurnId: queued.turn.queuedTurnId,
        status: 'dead',
        terminalReceipt: {
          outcome: 'dead',
          failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'could not admit turn' },
        },
      },
    ]);
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        settledAt: LATER,
      }),
    ).resolves.toMatchObject({ outcome: 'cancelled', turn: { status: 'cancelled' } });
    await expect(
      methods.listAgentQueuedTurnReceipts({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
      }),
    ).resolves.toEqual([]);
  });

  it('keeps an ambiguous admission fenced when its predecessor boundary is unavailable', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'ambiguous-admission' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-ambiguous-admission',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-ambiguous-admission',
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(
      claimInput(queued.turn.queuedTurnId, { claimId: 'delivery-ambiguous-admission' }),
    );
    await methods.beginAgentQueuedTurnAdmission({
      ...claimInput(queued.turn.queuedTurnId, { claimId: 'delivery-ambiguous-admission' }),
      admissionId: 'delivery-ambiguous-admission',
      startedAt: START,
    });
    await Turn.updateOne(
      { _id: queued.turn.queuedTurnId },
      { $unset: { admissionLineagePredecessorId: 1 } },
    );
    const incompleteEvidence = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'ambiguous-admission-evidence' }),
    );
    await Turn.updateOne(
      { _id: incompleteEvidence.turn.queuedTurnId },
      {
        $set: {
          status: 'admitted',
          terminalReceipt: {
            outcome: 'admitted',
            settledAt: START,
            lineagePredecessorId: rootLineageId(),
          },
        },
        $unset: { activeSlot: 1 },
      },
    );

    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(queued.turn.queuedTurnId, {
          claimId: 'replacement-delivery',
          claimBy: 'replacement-worker',
          now: LATER,
          leaseUntil: new Date(LATER.getTime() + 60_000),
        }),
      ),
    ).resolves.toEqual({ outcome: 'blocked', claim: null });
    await expect(
      methods.claimQueuedTurnsForAdmissionReconciliation({
        claimId: 'reconciliation-owner',
        claimBy: 'reconciliation-worker',
        now: LATER,
        leaseUntil: new Date(LATER.getTime() + 60_000),
        limit: 1,
      }),
    ).resolves.toMatchObject([
      {
        queuedTurnId: queued.turn.queuedTurnId,
        status: 'claimed',
        reconciliationClaimId: 'reconciliation-owner',
      },
    ]);

    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-ambiguous-admission',
        settledAt: LATER,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'admission result unavailable' },
        admissionEvidence: {
          generationId: 'generation-without-predecessor-proof',
          generationCreatedAt: 42,
        },
      }),
    ).resolves.toMatchObject({
      outcome: 'admission_indeterminate',
      turn: {
        status: 'claimed',
        admissionId: 'delivery-ambiguous-admission',
        deliveryState: 'published',
        terminalReceipt: { failure: { code: 'ADMISSION_INDETERMINATE' } },
      },
    });
    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-ambiguous-admission',
        settledAt: new Date(LATER.getTime() + 1),
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'duplicate terminal callback' },
      }),
    ).resolves.toMatchObject({ outcome: 'already_terminal' });
    const priority = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'priority-behind-indeterminate', priority: true }),
    );
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(priority.turn.queuedTurnId, {
          claimId: 'priority-behind-indeterminate',
          claimBy: 'worker-2',
          now: LATER,
          leaseUntil: new Date(LATER.getTime() + 60_000),
        }),
      ),
    ).resolves.toEqual({ outcome: 'blocked', claim: null });
    await expect(Turn.findOne({ _id: queued.turn.queuedTurnId }).lean()).resolves.toMatchObject({
      admissionSlot: true,
    });
    await expect(
      Turn.updateOne(
        { _id: priority.turn.queuedTurnId },
        {
          $set: {
            status: 'claimed',
            claimId: 'legacy-priority-claim',
            claimBy: 'legacy-worker',
            claimUntil: new Date(LATER.getTime() + 60_000),
          },
        },
      ),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
      }),
    ).resolves.toMatchObject({ outcome: 'not_cancellable' });
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(queued.turn.queuedTurnId, {
          claimId: 'delivery-ambiguous-admission',
          now: LATER,
          leaseUntil: new Date(LATER.getTime() + 60_000),
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'blocked' });
    await expect(
      methods.prepareAgentQueuedTurnConversationDeletion({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
      }),
    ).rejects.toThrow('admission must settle');

    /** A legacy worker changes its owner shell to `dead` when quarantine
     * begins. It may then claim a successor, but the common started-admission
     * index must prevent that successor from crossing the provider boundary. */
    await Turn.updateOne(
      { _id: queued.turn.queuedTurnId },
      { $set: { status: 'dead' }, $unset: { admissionSlot: 1 } },
    );
    await expect(
      Turn.updateOne(
        { _id: priority.turn.queuedTurnId },
        {
          $set: {
            status: 'claimed',
            claimId: 'legacy-priority-claim',
            claimBy: 'legacy-worker',
            claimUntil: new Date(LATER.getTime() + 60_000),
          },
        },
      ),
    ).resolves.toMatchObject({ modifiedCount: 1 });
    await expect(
      Turn.updateOne(
        { _id: priority.turn.queuedTurnId },
        {
          $set: {
            admissionId: 'legacy-priority-claim',
            admissionStartedAt: new Date(LATER.getTime() + 1),
          },
        },
      ),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('reconciles a root admission through explicit lineage without a timestamp boundary', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'root-lineage-reconciliation' }),
    );
    const deliveryKey = 'root-lineage-delivery';
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey,
      scheduledAt: START,
    });
    const queuedClaim = claimInput(queued.turn.queuedTurnId, { claimId: deliveryKey });
    await methods.claimNextAgentQueuedTurn(queuedClaim);
    await expect(
      methods.beginAgentQueuedTurnAdmission({
        ...queuedClaim,
        admissionId: deliveryKey,
        startedAt: START,
      }),
    ).resolves.toMatchObject({
      outcome: 'started',
      turn: { admissionLineagePredecessorId: rootLineageId() },
    });
    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey,
        settledAt: LATER,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'admission result unavailable' },
        admissionEvidence: { generationId: 'root-generation', generationCreatedAt: 42 },
      }),
    ).resolves.toMatchObject({
      outcome: 'admission_reconciled',
      turn: {
        status: 'admitted',
        terminalReceipt: {
          generationId: 'root-generation',
          generationCreatedAt: 42,
          lineagePredecessorId: rootLineageId(),
          rootPredecessor: true,
        },
      },
    });
  });

  it('reconstructs a pre-upgrade chained boundary during exact-evidence reconciliation', async () => {
    const predecessor = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'reconciled-predecessor',
        expectedPredecessorCreatedAt: 40,
      }),
    );
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'reconciled-admission', expectedPredecessorCreatedAt: 40 }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: predecessor.turn.queuedTurnId,
      deliveryKey: 'delivery-reconciled-predecessor',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: predecessor.turn.queuedTurnId,
      deliveryKey: 'delivery-reconciled-predecessor',
      scheduledAt: START,
    });
    const predecessorClaim = claimInput(predecessor.turn.queuedTurnId, {
      claimId: 'delivery-reconciled-predecessor',
    });
    await methods.claimNextAgentQueuedTurn(predecessorClaim);
    await methods.beginAgentQueuedTurnAdmission({
      ...predecessorClaim,
      admissionId: 'delivery-reconciled-predecessor',
      startedAt: START,
    });
    await methods.markAgentQueuedTurnAdmitted({
      ...predecessorClaim,
      admissionId: 'delivery-reconciled-predecessor',
      admissionMode: 'ordinary',
      generationId: 'generation-predecessor',
      generationCreatedAt: 41,
      effectivePredecessorCreatedAt: 40,
      lineagePredecessorId: rootLineageId(),
      settledAt: START,
    });
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-reconciled-admission',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-reconciled-admission',
      scheduledAt: START,
    });
    const admissionClaim = claimInput(queued.turn.queuedTurnId, {
      claimId: 'delivery-reconciled-admission',
    });
    await expect(methods.claimNextAgentQueuedTurn(admissionClaim)).resolves.toMatchObject({
      outcome: 'acquired',
    });
    await expect(
      methods.beginAgentQueuedTurnAdmission({
        ...admissionClaim,
        admissionId: 'delivery-reconciled-admission',
        startedAt: START,
      }),
    ).resolves.toMatchObject({
      outcome: 'started',
      turn: { expectedPredecessorCreatedAt: 40 },
    });

    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey: 'delivery-reconciled-admission',
        settledAt: LATER,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'admission result unavailable' },
        admissionEvidence: {
          generationId: 'generation-reconciled',
          generationCreatedAt: 42,
        },
      }),
    ).resolves.toMatchObject({
      outcome: 'admission_reconciled',
      turn: {
        status: 'admitted',
        terminalReceipt: {
          admissionId: 'delivery-reconciled-admission',
          generationId: 'generation-reconciled',
          generationCreatedAt: 42,
          effectivePredecessorCreatedAt: 41,
        },
      },
    });
  });

  it('reconciles a quarantined admission after exact evidence arrives and unblocks its successor', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'late-reconciled-admission',
        expectedPredecessorCreatedAt: 41,
      }),
    );
    const successor = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'late-reconciled-successor',
        expectedPredecessorCreatedAt: 41,
      }),
    );
    const deliveryKey = 'delivery-late-reconciled-admission';
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey,
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(
      claimInput(first.turn.queuedTurnId, { claimId: deliveryKey }),
    );
    await methods.beginAgentQueuedTurnAdmission({
      ...claimInput(first.turn.queuedTurnId, { claimId: deliveryKey }),
      admissionId: deliveryKey,
      startedAt: START,
    });
    await methods.deadLetterAgentQueuedTurn({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey,
      settledAt: LATER,
      failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'admission result unavailable' },
    });

    await expect(
      methods.claimQueuedTurnsForAdmissionReconciliation({
        claimId: 'reconciliation-1',
        claimBy: 'reconciler-1',
        now: new Date(LATER.getTime() + 1),
        leaseUntil: new Date(LATER.getTime() + 60_001),
      }),
    ).resolves.toMatchObject([{ queuedTurnId: first.turn.queuedTurnId }]);
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(successor.turn.queuedTurnId, { claimId: 'successor-delivery' }),
      ),
    ).resolves.toMatchObject({ outcome: 'blocked' });
    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: first.turn.queuedTurnId,
        deliveryKey,
        settledAt: LATER,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'admission result unavailable' },
        admissionEvidence: {
          generationId: 'generation-late-reconciled',
          generationCreatedAt: 43,
        },
      }),
    ).resolves.toMatchObject({ outcome: 'admission_reconciled', turn: { status: 'admitted' } });
    await expect(
      methods.claimQueuedTurnsForAdmissionReconciliation({
        claimId: 'reconciliation-2',
        claimBy: 'reconciler-1',
        now: new Date(LATER.getTime() + 1),
        leaseUntil: new Date(LATER.getTime() + 60_001),
      }),
    ).resolves.toEqual([]);
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(successor.turn.queuedTurnId, { claimId: 'successor-delivery' }),
      ),
    ).resolves.toMatchObject({ outcome: 'acquired' });
  });

  it('keeps protocol-v2 job evidence indeterminate until the exact source receipt arrives', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'source-fenced-evidence' }),
    );
    const successor = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'source-fenced-successor' }),
    );
    const deliveryKey = 'source-fenced-delivery';
    const claim = claimInput(first.turn.queuedTurnId, { claimId: deliveryKey });
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey,
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(claim);
    await methods.beginAgentQueuedTurnAdmission({
      ...claim,
      admissionId: deliveryKey,
      startedAt: START,
      admissionProtocolVersion: 2,
    });

    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: first.turn.queuedTurnId,
        deliveryKey,
        settledAt: LATER,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'source receipt unavailable' },
        admissionEvidence: {
          generationId: 'transient-job-generation',
          generationCreatedAt: 43,
        },
      }),
    ).resolves.toMatchObject({
      outcome: 'admission_indeterminate',
      turn: {
        status: 'claimed',
        admissionProtocolVersion: 2,
        admissionSlot: true,
        terminalReceipt: { failure: { code: 'ADMISSION_INDETERMINATE' } },
      },
    });
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(successor.turn.queuedTurnId, { claimId: 'source-fenced-successor' }),
      ),
    ).resolves.toMatchObject({ outcome: 'blocked' });

    /** A protocol-v2 owner created before admission slots existed can already
     * be in the legacy dead shell when its authoritative source receipt lands. */
    await Turn.updateOne(
      { _id: first.turn.queuedTurnId },
      {
        $set: { status: 'dead' },
        $unset: { admissionSlot: 1, claimId: 1, claimBy: 1, claimUntil: 1 },
      },
    );

    await expect(
      methods.markAgentQueuedTurnAdmitted({
        ...claim,
        admissionId: deliveryKey,
        admissionMode: 'ordinary',
        generationId: 'exact-source-generation',
        generationCreatedAt: 44,
        lineagePredecessorId: rootLineageId(),
        settledAt: new Date(LATER.getTime() + 1),
      }),
    ).resolves.toMatchObject({ outcome: 'admitted', turn: { status: 'admitted' } });
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(successor.turn.queuedTurnId, { claimId: 'source-fenced-successor' }),
      ),
    ).resolves.toMatchObject({ outcome: 'acquired' });
  });

  it('gives up an admission never confirmed, releasing the lane to its owner', async () => {
    const scope = { user, tenantId: 'tenant-1', conversationId: 'conversation-1' };
    const stuck = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ conversationId: 'conversation-1', clientRequestId: 'unconfirmed-1' }),
    );
    const deliveryKey = 'delivery-unconfirmed-1';
    await methods.reserveAgentQueuedTurnDelivery({
      ...scope,
      queuedTurnId: stuck.turn.queuedTurnId,
      deliveryKey,
    });
    await methods.markQueuedTurnScheduled({
      ...scope,
      queuedTurnId: stuck.turn.queuedTurnId,
      deliveryKey,
      scheduledAt: START,
    });
    const claim = {
      ...scope,
      queuedTurnId: stuck.turn.queuedTurnId,
      claimId: deliveryKey,
      claimBy: 'worker-gone',
      now: START,
      leaseUntil: LATER,
    };
    await methods.claimNextAgentQueuedTurn(claim);
    await methods.beginAgentQueuedTurnAdmission({
      ...claim,
      admissionId: deliveryKey,
      startedAt: START,
      admissionProtocolVersion: 2,
    });
    /* The worker that began the admission is gone: the turn is quarantined. */
    await methods.deadLetterAgentQueuedTurn({
      ...scope,
      queuedTurnId: stuck.turn.queuedTurnId,
      deliveryKey,
      settledAt: LATER,
      failure: { code: 'ADMISSION_INDETERMINATE', message: 'owner disappeared' },
    });
    await methods.enqueueAgentQueuedTurn(
      enqueueInput({ conversationId: 'conversation-1', clientRequestId: 'unconfirmed-2' }),
    );
    const later = new Date(LATER.getTime() + 1);
    const pending = () =>
      methods.hasPendingAgentQueuedTurn({
        userId: user.toString(),
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        now: later,
      });
    /* The quarantine holds the next turn back, and the owner cannot dismiss it. */
    await expect(pending()).resolves.toBe(false);
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        queuedTurnId: stuck.turn.queuedTurnId,
      }),
    ).resolves.toMatchObject({ outcome: 'not_cancellable' });

    await methods.claimQueuedTurnsForAdmissionReconciliation({
      claimId: 'reconcile-1',
      claimBy: 'reconciler-1',
      now: later,
      leaseUntil: new Date(later.getTime() + 60_000),
    });
    const expire = (
      overrides: Partial<Parameters<typeof methods.expireAgentQueuedTurnAdmission>[0]>,
    ) =>
      methods.expireAgentQueuedTurnAdmission({
        ...scope,
        queuedTurnId: stuck.turn.queuedTurnId,
        deliveryKey,
        claimId: 'reconcile-1',
        claimBy: 'reconciler-1',
        startedBefore: START,
        settledAt: later,
        ...overrides,
      });
    /* Still inside the window, or not this reconciler's claim: nothing changes. */
    await expect(expire({ startedBefore: new Date(START.getTime() - 1) })).resolves.toBe(false);
    await expect(expire({ claimId: 'reconcile-other' })).resolves.toBe(false);
    await expect(expire({})).resolves.toBe(true);
    await expect(expire({})).resolves.toBe(false);

    const stored = await Turn.findById(stuck.turn.queuedTurnId).lean();
    expect(stored).toMatchObject({
      status: 'dead',
      terminalReceipt: { outcome: 'dead', failure: { code: 'ADMISSION_UNCONFIRMED' } },
    });
    expect(stored?.admissionStartedAt).toBeUndefined();
    expect(stored?.reconciliationClaimId).toBeUndefined();
    expect(stored?.activeSlot).toBeUndefined();

    /* A late receipt can no longer turn it into an admitted turn. */
    await expect(
      methods.markAgentQueuedTurnAdmitted({
        ...claim,
        admissionId: deliveryKey,
        admissionMode: 'ordinary',
        settledAt: later,
      }),
    ).resolves.not.toMatchObject({ outcome: 'admitted' });
    /* It is an ordinary dead row now: the owner dismisses it and the lane moves. */
    await expect(pending()).resolves.toBe(false);
    await expect(
      methods.cancelAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        queuedTurnId: stuck.turn.queuedTurnId,
      }),
    ).resolves.toMatchObject({ outcome: 'cancelled' });
    await expect(pending()).resolves.toBe(true);
  });

  it('leases reconciliation fairly while preserving a late exact receipt', async () => {
    const quarantine = async (conversationId: string, clientRequestId: string) => {
      const queued = await methods.enqueueAgentQueuedTurn(
        enqueueInput({ conversationId, clientRequestId }),
      );
      const deliveryKey = `delivery-${clientRequestId}`;
      const scope = { user, tenantId: 'tenant-1', conversationId };
      await methods.reserveAgentQueuedTurnDelivery({
        ...scope,
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey,
      });
      await methods.markQueuedTurnScheduled({
        ...scope,
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey,
        scheduledAt: START,
      });
      const claim = {
        ...scope,
        queuedTurnId: queued.turn.queuedTurnId,
        claimId: deliveryKey,
        claimBy: 'worker-1',
        now: START,
        leaseUntil: LATER,
      };
      await methods.claimNextAgentQueuedTurn(claim);
      await methods.beginAgentQueuedTurnAdmission({
        ...claim,
        admissionId: deliveryKey,
        startedAt: START,
        admissionProtocolVersion: 2,
      });
      await methods.deadLetterAgentQueuedTurn({
        ...scope,
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey,
        settledAt: LATER,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'admission result unavailable' },
      });
      return { queued, deliveryKey, claim };
    };
    const first = await quarantine('conversation-1', 'reconciliation-fair-1');
    const second = await quarantine('conversation-2', 'reconciliation-fair-2');
    const claimNow = new Date(LATER.getTime() + 1);
    const firstBatch = await methods.claimQueuedTurnsForAdmissionReconciliation({
      claimId: 'reconciliation-fair-claim-1',
      claimBy: 'reconciler-1',
      now: claimNow,
      leaseUntil: new Date(claimNow.getTime() + 60_000),
      limit: 1,
    });
    expect(firstBatch).toMatchObject([{ queuedTurnId: first.queued.turn.queuedTurnId }]);
    await methods.deferAgentQueuedTurnAdmissionReconciliation({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.queued.turn.queuedTurnId,
      deliveryKey: first.deliveryKey,
      claimId: 'reconciliation-fair-claim-1',
      claimBy: 'reconciler-1',
      availableAt: new Date(claimNow.getTime() + 60_000),
    });

    const secondBatch = await methods.claimQueuedTurnsForAdmissionReconciliation({
      claimId: 'reconciliation-fair-claim-2',
      claimBy: 'reconciler-1',
      now: claimNow,
      leaseUntil: new Date(claimNow.getTime() + 60_000),
      limit: 1,
    });
    expect(secondBatch).toMatchObject([{ queuedTurnId: second.queued.turn.queuedTurnId }]);
    await expect(
      methods.deferAgentQueuedTurnAdmissionReconciliation({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-2',
        queuedTurnId: second.queued.turn.queuedTurnId,
        deliveryKey: second.deliveryKey,
        claimId: 'reconciliation-fair-claim-2',
        claimBy: 'reconciler-1',
        availableAt: new Date(claimNow.getTime() + 60_000),
      }),
    ).resolves.toBe(true);
    await expect(
      methods.markAgentQueuedTurnAdmitted({
        ...second.claim,
        admissionId: second.deliveryKey,
        admissionMode: 'ordinary',
        generationId: 'generation-late-proof',
        generationCreatedAt: 44,
        lineagePredecessorId: rootLineageId(),
        settledAt: new Date(claimNow.getTime() + 1),
      }),
    ).resolves.toMatchObject({ outcome: 'admitted', turn: { status: 'admitted' } });
  });

  it('scopes effective predecessor epochs to one captured queue root', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'root-a-1', expectedPredecessorCreatedAt: 10 }),
    );
    const sameRoot = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'root-a-2', expectedPredecessorCreatedAt: 10 }),
    );
    const laterRoot = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'root-b-1',
        parentMessageId: 'parent-2',
        expectedPredecessorCreatedAt: 10,
      }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey: 'admission-root-a',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey: 'admission-root-a',
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId));
    await methods.beginAgentQueuedTurnAdmission({
      ...claimInput(first.turn.queuedTurnId),
      admissionId: 'admission-root-a',
      startedAt: START,
    });
    await methods.markAgentQueuedTurnAdmitted({
      ...claimInput(first.turn.queuedTurnId),
      admissionId: 'admission-root-a',
      admissionMode: 'ordinary',
      generationCreatedAt: 11,
      effectivePredecessorCreatedAt: 10,
      lineagePredecessorId: rootLineageId(),
      settledAt: START,
    });

    await expect(
      methods.getEffectiveAgentQueuedTurnPredecessor({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        sequence: sameRoot.turn.sequence,
        rootParentMessageId: 'parent-1',
        expectedPredecessorCreatedAt: 10,
      }),
    ).resolves.toEqual({
      effectivePredecessorCreatedAt: 11,
      lineagePredecessorId: first.turn.queuedTurnId,
    });
    await expect(
      methods.getEffectiveAgentQueuedTurnPredecessor({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        sequence: laterRoot.turn.sequence,
        rootParentMessageId: 'parent-2',
        expectedPredecessorCreatedAt: 10,
      }),
    ).resolves.toEqual({
      effectivePredecessorCreatedAt: 10,
      lineagePredecessorId: rootLineageId('parent-2'),
    });

    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: sameRoot.turn.queuedTurnId,
      deliveryKey: 'admission-root-a-2',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: sameRoot.turn.queuedTurnId,
      deliveryKey: 'admission-root-a-2',
      scheduledAt: START,
    });
    const sameRootClaim = claimInput(sameRoot.turn.queuedTurnId, {
      claimId: 'admission-root-a-2',
    });
    await methods.claimNextAgentQueuedTurn(sameRootClaim);
    await methods.beginAgentQueuedTurnAdmission({
      ...sameRootClaim,
      admissionId: 'admission-root-a-2',
      startedAt: START,
    });
    await methods.markAgentQueuedTurnAdmitted({
      ...sameRootClaim,
      admissionId: 'admission-root-a-2',
      admissionMode: 'ordinary',
      generationCreatedAt: 12,
      effectivePredecessorCreatedAt: 11,
      lineagePredecessorId: first.turn.queuedTurnId,
      settledAt: START,
    });
    await expect(
      methods.getAgentQueuedTurnByClientRequestId({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        clientRequestId: 'root-a-2',
      }),
    ).resolves.toMatchObject({
      terminalReceipt: { effectivePredecessorCreatedAt: 11 },
    });
  });

  it.each([
    ['a newer one sent outside the queue', 10, 20, 20],
    ['none that is still known', 10, 0, 0],
    ['no reading from the caller', 10, undefined, 10],
    ['a turn that follows no generation', undefined, 20, undefined],
  ])('fences an admission on the latest generation: %s', async (_case, root, latest, fence) => {
    const { turn } = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'latest-generation',
        ...(root != null && { expectedPredecessorCreatedAt: root }),
      }),
    );
    const delivery = 'latest-generation-delivery';
    const scope = {
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: turn.queuedTurnId,
      deliveryKey: delivery,
    };
    await methods.reserveAgentQueuedTurnDelivery(scope);
    await methods.markQueuedTurnScheduled({ ...scope, scheduledAt: START });
    const claimed = claimInput(turn.queuedTurnId, { claimId: delivery });
    await methods.claimNextAgentQueuedTurn(claimed);

    const admission = await methods.beginAgentQueuedTurnAdmission({
      ...claimed,
      admissionId: delivery,
      startedAt: START,
      ...(latest != null && { settledGenerationCreatedAt: latest }),
    });

    expect(admission.outcome).toBe('started');
    expect(admission.turn?.admissionEffectivePredecessorCreatedAt).toBe(fence);
    expect(admission.turn?.admissionLineagePredecessorId).toBe(rootLineageId());
  });

  it('uses queued-turn identity when consecutive generations share a timestamp', async () => {
    const first = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'same-timestamp-first', expectedPredecessorCreatedAt: 10 }),
    );
    const second = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'same-timestamp-second', expectedPredecessorCreatedAt: 10 }),
    );
    const firstDelivery = 'same-timestamp-first-delivery';
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey: firstDelivery,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: first.turn.queuedTurnId,
      deliveryKey: firstDelivery,
      scheduledAt: START,
    });
    const firstClaim = claimInput(first.turn.queuedTurnId, { claimId: firstDelivery });
    await methods.claimNextAgentQueuedTurn(firstClaim);
    await methods.beginAgentQueuedTurnAdmission({
      ...firstClaim,
      admissionId: firstDelivery,
      startedAt: START,
    });
    await methods.markAgentQueuedTurnAdmitted({
      ...firstClaim,
      admissionId: firstDelivery,
      admissionMode: 'ordinary',
      generationCreatedAt: 10,
      effectivePredecessorCreatedAt: 10,
      lineagePredecessorId: rootLineageId(),
      settledAt: START,
    });

    const secondDelivery = 'same-timestamp-second-delivery';
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: second.turn.queuedTurnId,
      deliveryKey: secondDelivery,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: second.turn.queuedTurnId,
      deliveryKey: secondDelivery,
      scheduledAt: LATER,
    });
    const secondClaim = claimInput(second.turn.queuedTurnId, {
      claimId: secondDelivery,
      now: LATER,
      leaseUntil: new Date(LATER.getTime() + 60_000),
    });
    await methods.claimNextAgentQueuedTurn(secondClaim);
    await expect(
      methods.beginAgentQueuedTurnAdmission({
        ...secondClaim,
        admissionId: secondDelivery,
        startedAt: LATER,
      }),
    ).resolves.toMatchObject({
      outcome: 'started',
      turn: {
        admissionEffectivePredecessorCreatedAt: 10,
        admissionLineagePredecessorId: first.turn.queuedTurnId,
      },
    });
  });

  it('fails closed when an admitted predecessor lacks generation evidence', async () => {
    const incomplete = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'incomplete-predecessor', expectedPredecessorCreatedAt: 10 }),
    );
    const target = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'after-incomplete-predecessor',
        expectedPredecessorCreatedAt: 10,
      }),
    );
    await Turn.updateOne(
      { _id: incomplete.turn.queuedTurnId },
      {
        $set: {
          status: 'admitted',
          terminalReceipt: {
            outcome: 'admitted',
            settledAt: START,
            effectivePredecessorCreatedAt: 10,
            lineagePredecessorId: rootLineageId(),
          },
        },
        $unset: { activeSlot: 1 },
      },
    );
    const deliveryKey = 'after-incomplete-delivery';
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: target.turn.queuedTurnId,
      deliveryKey,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: target.turn.queuedTurnId,
      deliveryKey,
      scheduledAt: START,
    });
    const targetClaim = claimInput(target.turn.queuedTurnId, { claimId: deliveryKey });
    await methods.claimNextAgentQueuedTurn(targetClaim);
    await expect(
      methods.beginAgentQueuedTurnAdmission({
        ...targetClaim,
        admissionId: deliveryKey,
        startedAt: START,
      }),
    ).resolves.toMatchObject({
      outcome: 'order_unavailable',
      turn: {
        status: 'dead',
        terminalReceipt: {
          failure: { code: 'QUEUED_TURN_ADMISSION_ORDER_UNAVAILABLE' },
        },
      },
    });
  });

  it('derives the predecessor from admission order when priority overtakes sequence', async () => {
    const normal = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'priority-normal', expectedPredecessorCreatedAt: 10 }),
    );
    const priority = await methods.enqueueAgentQueuedTurn(
      enqueueInput({
        clientRequestId: 'priority-overtake',
        expectedPredecessorCreatedAt: 10,
        priority: true,
      }),
    );
    const priorityDelivery = 'admission-priority-overtake';
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: priority.turn.queuedTurnId,
      deliveryKey: priorityDelivery,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: priority.turn.queuedTurnId,
      deliveryKey: priorityDelivery,
      scheduledAt: START,
    });
    const priorityClaim = claimInput(priority.turn.queuedTurnId, {
      claimId: priorityDelivery,
    });
    await expect(methods.claimNextAgentQueuedTurn(priorityClaim)).resolves.toMatchObject({
      outcome: 'acquired',
    });
    await methods.beginAgentQueuedTurnAdmission({
      ...priorityClaim,
      admissionId: priorityDelivery,
      startedAt: START,
    });
    await methods.markAgentQueuedTurnAdmitted({
      ...priorityClaim,
      admissionId: priorityDelivery,
      admissionMode: 'ordinary',
      generationCreatedAt: 11,
      effectivePredecessorCreatedAt: 10,
      lineagePredecessorId: rootLineageId(),
      settledAt: START,
    });

    await Turn.updateOne(
      { _id: priority.turn.queuedTurnId },
      {
        $unset: {
          'terminalReceipt.effectivePredecessorCreatedAt': 1,
          'terminalReceipt.lineagePredecessorId': 1,
        },
      },
    );
    await expect(
      methods.getEffectiveAgentQueuedTurnPredecessor({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        sequence: normal.turn.sequence,
        rootParentMessageId: 'parent-1',
        expectedPredecessorCreatedAt: 10,
        allowLegacyPredecessorInference: true,
      }),
    ).resolves.toEqual({
      effectivePredecessorCreatedAt: 11,
      lineagePredecessorId: priority.turn.queuedTurnId,
    });
    await Turn.updateOne(
      { _id: priority.turn.queuedTurnId },
      {
        $set: {
          'terminalReceipt.effectivePredecessorCreatedAt': 10,
          'terminalReceipt.lineagePredecessorId': rootLineageId(),
        },
      },
    );

    const normalDelivery = 'admission-priority-normal';
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: normal.turn.queuedTurnId,
      deliveryKey: normalDelivery,
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: normal.turn.queuedTurnId,
      deliveryKey: normalDelivery,
      scheduledAt: START,
    });
    const normalClaim = claimInput(normal.turn.queuedTurnId, { claimId: normalDelivery });
    await expect(methods.claimNextAgentQueuedTurn(normalClaim)).resolves.toMatchObject({
      outcome: 'acquired',
    });
    await methods.beginAgentQueuedTurnAdmission({
      ...normalClaim,
      admissionId: normalDelivery,
      startedAt: LATER,
    });
    await methods.markAgentQueuedTurnAdmitted({
      ...normalClaim,
      admissionId: normalDelivery,
      admissionMode: 'ordinary',
      generationCreatedAt: 12,
      effectivePredecessorCreatedAt: 11,
      lineagePredecessorId: priority.turn.queuedTurnId,
      settledAt: LATER,
    });
    await Turn.updateOne(
      { _id: normal.turn.queuedTurnId },
      { $unset: { 'terminalReceipt.effectivePredecessorCreatedAt': 1 } },
    );

    await expect(
      methods.getAgentQueuedTurnByClientRequestId({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        clientRequestId: 'priority-normal',
      }),
    ).resolves.toMatchObject({
      terminalReceipt: { effectivePredecessorCreatedAt: 11 },
    });

    await Turn.updateMany(
      { _id: { $in: [priority.turn.queuedTurnId, normal.turn.queuedTurnId] } },
      {
        $unset: {
          'terminalReceipt.effectivePredecessorCreatedAt': 1,
          'terminalReceipt.lineagePredecessorId': 1,
        },
      },
    );
    const ambiguous = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'priority-ambiguous', expectedPredecessorCreatedAt: 10 }),
    );
    await expect(
      methods.getEffectiveAgentQueuedTurnPredecessor({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        sequence: ambiguous.turn.sequence,
        rootParentMessageId: 'parent-1',
        expectedPredecessorCreatedAt: 10,
      }),
    ).resolves.toBeNull();
  });

  it('rejects an inferred legacy edge that reconnects to an exact-edge tail', async () => {
    const exact = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'cycle-exact', expectedPredecessorCreatedAt: 10 }),
    );
    const legacy = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'cycle-legacy', expectedPredecessorCreatedAt: 10 }),
    );
    const target = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'cycle-target', expectedPredecessorCreatedAt: 10 }),
    );
    await Turn.updateOne(
      { _id: exact.turn.queuedTurnId },
      {
        $set: {
          status: 'admitted',
          terminalReceipt: {
            outcome: 'admitted',
            settledAt: START,
            generationCreatedAt: 11,
            effectivePredecessorCreatedAt: 10,
          },
        },
        $unset: { activeSlot: 1 },
      },
    );
    await Turn.updateOne(
      { _id: legacy.turn.queuedTurnId },
      {
        $set: {
          status: 'admitted',
          terminalReceipt: {
            outcome: 'admitted',
            settledAt: START,
            generationCreatedAt: 11,
          },
        },
        $unset: { activeSlot: 1 },
      },
    );

    await expect(
      methods.getEffectiveAgentQueuedTurnPredecessor({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        sequence: target.turn.sequence,
        rootParentMessageId: 'parent-1',
        expectedPredecessorCreatedAt: 10,
        allowLegacyPredecessorInference: true,
      }),
    ).resolves.toBeNull();
  });

  it('does not repair a legacy receipt through its successor edge', async () => {
    const target = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'repair-target', expectedPredecessorCreatedAt: 10 }),
    );
    const successor = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'repair-successor', expectedPredecessorCreatedAt: 10 }),
    );
    await Turn.updateOne(
      { _id: target.turn.queuedTurnId },
      {
        $set: {
          status: 'admitted',
          terminalReceipt: {
            outcome: 'admitted',
            settledAt: START,
            generationCreatedAt: 10,
          },
        },
        $unset: { activeSlot: 1 },
      },
    );
    await Turn.updateOne(
      { _id: successor.turn.queuedTurnId },
      {
        $set: {
          status: 'admitted',
          terminalReceipt: {
            outcome: 'admitted',
            settledAt: LATER,
            generationCreatedAt: 11,
            effectivePredecessorCreatedAt: 10,
          },
        },
        $unset: { activeSlot: 1 },
      },
    );

    const repaired = await methods.getAgentQueuedTurnByClientRequestId({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      clientRequestId: 'repair-target',
    });
    expect(repaired?.terminalReceipt?.effectivePredecessorCreatedAt).toBeUndefined();
  });

  it('keeps exact late evidence quarantined behind an ambiguous legacy successor', async () => {
    const target = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'reconcile-target', expectedPredecessorCreatedAt: 10 }),
    );
    const successor = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'reconcile-successor', expectedPredecessorCreatedAt: 10 }),
    );
    const deliveryKey = 'reconcile-target-delivery';
    await Turn.updateOne(
      { _id: target.turn.queuedTurnId },
      {
        $set: {
          status: 'claimed',
          deliveryKey,
          deliveryState: 'published',
          claimId: deliveryKey,
          claimBy: 'worker-1',
          claimUntil: LATER,
          admissionId: deliveryKey,
          admissionStartedAt: START,
        },
      },
    );
    await Turn.updateOne(
      { _id: successor.turn.queuedTurnId },
      {
        $set: {
          status: 'admitted',
          terminalReceipt: {
            outcome: 'admitted',
            settledAt: LATER,
            generationCreatedAt: 11,
            effectivePredecessorCreatedAt: 10,
          },
        },
        $unset: { activeSlot: 1 },
      },
    );

    await expect(
      methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: target.turn.queuedTurnId,
        deliveryKey,
        settledAt: LATER,
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'result unavailable' },
        admissionEvidence: { generationCreatedAt: 10 },
      }),
    ).resolves.toMatchObject({
      outcome: 'admission_indeterminate',
      turn: {
        status: 'claimed',
        terminalReceipt: {
          failure: { code: 'ADMISSION_INDETERMINATE' },
        },
      },
    });
  });

  it('projects the newest failures when more than 100 dead receipts await dismissal', async () => {
    const deadIds: string[] = [];
    for (let index = 0; index < 101; index++) {
      const queued = await methods.enqueueAgentQueuedTurn(
        enqueueInput({ clientRequestId: `dead-${index}`, text: `dead ${index}` }),
      );
      const deliveryKey = `delivery-${index}`;
      await methods.reserveAgentQueuedTurnDelivery({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey,
      });
      await methods.markQueuedTurnScheduled({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey,
        scheduledAt: START,
      });
      await methods.deadLetterAgentQueuedTurn({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        queuedTurnId: queued.turn.queuedTurnId,
        deliveryKey,
        settledAt: START,
        failure: { code: 'FAILED', message: `failure ${index}` },
      });
      deadIds.push(queued.turn.queuedTurnId);
    }

    const receipts = await methods.listAgentQueuedTurnReceipts({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
    });
    expect(receipts).toHaveLength(100);
    expect(receipts.map((turn) => turn.queuedTurnId)).toContain(deadIds[100]);
    expect(receipts.map((turn) => turn.queuedTurnId)).not.toContain(deadIds[0]);
  });

  it('isolates owner, tenant, and conversation scopes and deletes exact scopes', async () => {
    const otherUser = new mongoose.Types.ObjectId();
    await Promise.all([
      methods.enqueueAgentQueuedTurn(enqueueInput({ clientRequestId: 'keep', text: 'keep' })),
      methods.enqueueAgentQueuedTurn(
        enqueueInput({
          clientRequestId: 'other-conversation',
          conversationId: 'conversation-2',
          text: 'other conversation',
        }),
      ),
      methods.enqueueAgentQueuedTurn(
        enqueueInput({
          clientRequestId: 'other-user',
          user: otherUser,
          text: 'other user',
        }),
      ),
    ]);

    expect(
      await methods.deleteAgentQueuedTurns({
        user,
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
      }),
    ).toBe(1);
    expect(await Turn.countDocuments()).toBe(2);
    expect(await Sequence.countDocuments()).toBe(2);
  });

  it('purges a user across every tenant while preserving other users', async () => {
    const otherUser = new mongoose.Types.ObjectId();
    await Promise.all([
      methods.enqueueAgentQueuedTurn(enqueueInput({ clientRequestId: 'tenant-one' })),
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ tenantId: 'tenant-2', clientRequestId: 'tenant-two' }),
      ),
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ tenantId: undefined, clientRequestId: 'untenant' }),
      ),
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ user: otherUser, clientRequestId: 'other-user' }),
      ),
    ]);

    await expect(methods.deleteAllAgentQueuedTurnsForUser({ user })).resolves.toBe(3);
    expect(await Turn.countDocuments({ user })).toBe(0);
    expect(await Sequence.countDocuments({ user })).toBe(0);
    expect(await Turn.countDocuments({ user: otherUser })).toBe(1);
    expect(await Sequence.countDocuments({ user: otherUser })).toBe(1);
  });

  it('prepares conversation deletion for replay-safe delivery retirement before payload purge', async () => {
    const tenantOne = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'delete-tenant-one' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: tenantOne.turn.queuedTurnId,
      deliveryKey: 'delivery-delete-one',
    });
    await Sequence.updateOne(
      { user, tenantId: 'tenant-1', conversationId: 'conversation-1' },
      {
        $set: {
          writerId: 'enqueue-in-flight',
          writerUntil: new Date(Date.now() + 25),
        },
      },
    );
    await methods.enqueueAgentQueuedTurn(
      enqueueInput({ tenantId: 'tenant-2', clientRequestId: 'delete-tenant-two' }),
    );
    await methods.enqueueAgentQueuedTurn(
      enqueueInput({ conversationId: 'conversation-2', clientRequestId: 'keep-conversation' }),
    );
    const untouched = await Turn.find({ _id: { $ne: tenantOne.turn.queuedTurnId } })
      .sort('_id')
      .lean();

    await expect(
      methods.prepareAgentQueuedTurnConversationDeletion({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
        settledAt: START,
      }),
    ).resolves.toEqual(['delivery-delete-one']);
    await expect(
      Sequence.findOne({ user, tenantId: 'tenant-1', conversationId: 'conversation-1' }).lean(),
    ).resolves.toMatchObject({ retiredAt: START });
    expect(
      await Turn.findById(tenantOne.turn.queuedTurnId).select('status terminalReceipt').lean(),
    ).toMatchObject({
      status: 'cancelled',
      terminalReceipt: { failure: { code: 'OWNER_DRAINED' } },
    });
    await expect(methods.findQueuedTurnsNeedingDelivery()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          queuedTurnId: tenantOne.turn.queuedTurnId,
          deliveryState: 'publishing',
        }),
      ]),
    );
    await expect(
      methods.deletePreparedAgentQueuedTurnConversations({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
      }),
    ).rejects.toThrow('deliveries must retire');
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: tenantOne.turn.queuedTurnId,
      deliveryKey: 'delivery-delete-one',
      scheduledAt: START,
    });
    await expect(
      methods.markAgentQueuedTurnDeliveryRetired({ deliveryKey: 'delivery-delete-one' }),
    ).resolves.toBe(true);
    await expect(
      methods.deletePreparedAgentQueuedTurnConversations({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
      }),
    ).resolves.toBe(1);
    expect(await Turn.countDocuments({ user, conversationId: 'conversation-1' })).toBe(1);
    await expect(Turn.find().sort('_id').lean()).resolves.toEqual(untouched);
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({ clientRequestId: 'cannot-reopen-deleted-lane' }),
      ),
    ).rejects.toBeInstanceOf(AgentQueuedTurnLaneRetiredError);

    await methods.prepareAgentQueuedTurnConversationDeletion({
      user,
      targets: [{ conversationId: 'conversation-1', allTenants: true }],
      settledAt: START,
    });
    await methods.deletePreparedAgentQueuedTurnConversations({
      user,
      targets: [{ conversationId: 'conversation-1', allTenants: true }],
    });
    expect(await Turn.countDocuments({ user, conversationId: 'conversation-1' })).toBe(0);
    expect(await Turn.countDocuments({ user, conversationId: 'conversation-2' })).toBe(1);
    await expect(Turn.find({ conversationId: 'conversation-2' }).lean()).resolves.toEqual(
      untouched.filter((turn) => turn.conversationId === 'conversation-2'),
    );
  });

  it.each(['reserving', 'queued', 'claimed'] as const)(
    'only cancels selected conversation lanes with %s turns',
    async (status) => {
      const otherUser = new mongoose.Types.ObjectId();
      const scopes = [
        { conversationId: 'conversation-1', tenantId: 'tenant-1' },
        { conversationId: 'conversation-3', tenantId: undefined },
        { conversationId: 'conversation-2', tenantId: 'tenant-1' },
        { conversationId: 'conversation-1', tenantId: 'tenant-2' },
        { conversationId: 'conversation-1', tenantId: undefined },
        { conversationId: 'conversation-1', tenantId: 'tenant-1', user: otherUser },
      ];
      const turns = await Promise.all(
        scopes.map((scope, index) =>
          methods.enqueueAgentQueuedTurn(
            enqueueInput({ ...scope, clientRequestId: `isolation-${index}` }),
          ),
        ),
      );
      if (status === 'reserving') {
        await Turn.updateMany({}, { $set: { status, reservationWriterId: 'pending-writer' } });
      } else if (status === 'claimed') {
        for (const [index, scope] of scopes.entries()) {
          await expect(
            methods.claimNextAgentQueuedTurn(claimInput(turns[index].turn.queuedTurnId, scope)),
          ).resolves.toMatchObject({ outcome: 'acquired' });
        }
      }
      const untouchedIds = turns.slice(2).map(({ turn }) => turn.queuedTurnId);
      const untouched = await Turn.find({ _id: { $in: untouchedIds } })
        .sort('_id')
        .lean();
      const untouchedLanes = await Sequence.find({
        laneId: { $in: untouched.map((turn) => turn.laneId!) },
      })
        .sort('_id')
        .lean();
      const input = { user, targets: scopes.slice(0, 2), settledAt: START };

      await expect(methods.prepareAgentQueuedTurnConversationDeletion(input)).resolves.toEqual([]);
      for (const { turn } of turns.slice(0, 2)) {
        await expect(Turn.findById(turn.queuedTurnId).lean()).resolves.toMatchObject({
          status: 'cancelled',
          deliveryState: 'retired',
          terminalReceipt: { failure: { code: 'OWNER_DRAINED' } },
        });
      }
      await expect(
        Turn.find({ _id: { $in: untouchedIds } })
          .sort('_id')
          .lean(),
      ).resolves.toEqual(untouched);
      await expect(methods.deletePreparedAgentQueuedTurnConversations(input)).resolves.toBe(2);
      await expect(Turn.find().sort('_id').lean()).resolves.toEqual(untouched);
      await expect(
        Sequence.find({ laneId: { $in: untouched.map((turn) => turn.laneId!) } })
          .sort('_id')
          .lean(),
      ).resolves.toEqual(untouchedLanes);
    },
  );

  it.each([
    { name: 'tenant-scoped', targets: [{ conversationId: 'empty-chat', tenantId: 'tenant-1' }] },
    { name: 'legacy tenantless', targets: [{ conversationId: 'conversation-1' }] },
    {
      name: 'another tenant',
      targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-2' }],
    },
    { name: 'all tenants', targets: [{ conversationId: 'empty-chat', allTenants: true as const }] },
  ])(
    'deletes an empty $name conversation despite an unrelated published delivery',
    async ({ targets }) => {
      const queued = await methods.enqueueAgentQueuedTurn(enqueueInput());
      const deliveryKey = 'unrelated-published-delivery';
      const delivery = { ...claimInput(queued.turn.queuedTurnId), deliveryKey };
      await methods.reserveAgentQueuedTurnDelivery(delivery);
      await methods.markQueuedTurnScheduled({ ...delivery, scheduledAt: START });
      await methods.claimNextAgentQueuedTurn(delivery);
      await methods.beginAgentQueuedTurnAdmission({
        ...delivery,
        admissionId: deliveryKey,
        startedAt: START,
      });
      await methods.markAgentQueuedTurnAdmitted({
        ...delivery,
        admissionId: deliveryKey,
        admissionMode: 'ordinary',
        generationCreatedAt: 42,
        lineagePredecessorId: rootLineageId(),
        settledAt: LATER,
      });
      const untouched = await Turn.findById(queued.turn.queuedTurnId).lean();
      expect(untouched).toMatchObject({ status: 'admitted', deliveryState: 'published' });
      const lane = await Sequence.findOne({ laneId: untouched?.laneId }).lean();
      const input = { user, targets, settledAt: START };

      await expect(methods.prepareAgentQueuedTurnConversationDeletion(input)).resolves.toEqual([]);
      await expect(methods.deletePreparedAgentQueuedTurnConversations(input)).resolves.toBe(0);
      await expect(methods.prepareAgentQueuedTurnConversationDeletion(input)).resolves.toEqual([]);
      await expect(methods.deletePreparedAgentQueuedTurnConversations(input)).resolves.toBe(0);
      await expect(Turn.findById(queued.turn.queuedTurnId).lean()).resolves.toEqual(untouched);
      await expect(Sequence.findOne({ laneId: untouched?.laneId }).lean()).resolves.toEqual(lane);
    },
  );

  it('includes preexisting dead deliveries in conversation retirement', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'dead-before-delete' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-dead-before-delete',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-dead-before-delete',
      scheduledAt: START,
    });
    const claim = await methods.claimNextAgentQueuedTurn(claimInput(queued.turn.queuedTurnId));
    expect(claim.outcome).toBe('acquired');
    if (claim.outcome !== 'acquired') {
      throw new Error('Expected queued-turn claim');
    }
    await methods.releaseAgentQueuedTurn({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      claimId: claim.claim.claimId,
      claimBy: claim.claim.claimBy,
      disposition: 'dead',
      settledAt: START,
      failure: { code: 'TEST_DEAD', message: 'dead before conversation deletion' },
    });

    await expect(
      methods.prepareAgentQueuedTurnConversationDeletion({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
      }),
    ).resolves.toEqual(['delivery-dead-before-delete']);
  });

  it('keeps an admission-crossing delivery and its conversation until admission settles', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'admission-during-delete' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-admission-during-delete',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-admission-during-delete',
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(claimInput(queued.turn.queuedTurnId));
    await expect(
      methods.beginAgentQueuedTurnAdmission({
        ...claimInput(queued.turn.queuedTurnId),
        admissionId: 'delivery-admission-during-delete',
        startedAt: START,
      }),
    ).resolves.toMatchObject({ outcome: 'started' });

    await expect(
      methods.prepareAgentQueuedTurnConversationDeletion({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
        settledAt: START,
      }),
    ).rejects.toThrow('admission must settle');
    await expect(Turn.findById(queued.turn.queuedTurnId).lean()).resolves.toMatchObject({
      status: 'claimed',
      admissionId: 'delivery-admission-during-delete',
    });
    await expect(
      Sequence.findOne({ user, tenantId: 'tenant-1', conversationId: 'conversation-1' }).lean(),
    ).resolves.not.toHaveProperty('retiredAt');

    await methods.markAgentQueuedTurnAdmitted({
      ...claimInput(queued.turn.queuedTurnId),
      admissionId: 'delivery-admission-during-delete',
      admissionMode: 'ordinary',
      generationCreatedAt: 42,
      lineagePredecessorId: rootLineageId(),
      settledAt: LATER,
    });
    await expect(
      methods.prepareAgentQueuedTurnConversationDeletion({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
        settledAt: LATER,
      }),
    ).resolves.toEqual(['delivery-admission-during-delete']);
    await expect(
      methods.deletePreparedAgentQueuedTurnConversations({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
      }),
    ).rejects.toThrow('deliveries must retire');
    await expect(
      methods.markAgentQueuedTurnDeliveryRetired({
        deliveryKey: 'delivery-admission-during-delete',
      }),
    ).resolves.toBe(true);
    await expect(
      methods.deletePreparedAgentQueuedTurnConversations({
        user,
        targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
      }),
    ).resolves.toBe(1);
  });

  it('fences a stale writer that resumes after conversation deletion', async () => {
    const remoteMethods = createAgentQueuedTurnMethods(mongoose);
    const originalDistinct = Turn.distinct.bind(Turn);
    let releaseDistinct!: () => void;
    let reportDistinct!: () => void;
    const distinctReleased = new Promise<void>((resolve) => {
      releaseDistinct = resolve;
    });
    const distinctReached = new Promise<void>((resolve) => {
      reportDistinct = resolve;
    });
    const distinctSpy = jest.spyOn(Turn, 'distinct').mockImplementationOnce(
      (...args: Parameters<typeof Turn.distinct>) =>
        (async () => {
          const result = await originalDistinct(...args);
          reportDistinct();
          await distinctReleased;
          return result;
        })() as ReturnType<typeof Turn.distinct>,
    );
    const enqueue = methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'stale-writer-after-delete' }),
    );
    await distinctReached;
    await Sequence.updateOne(
      { user, tenantId: 'tenant-1', conversationId: 'conversation-1' },
      { $set: { writerUntil: new Date(0) } },
    );
    await remoteMethods.prepareAgentQueuedTurnConversationDeletion({
      user,
      targets: [{ conversationId: 'conversation-1', tenantId: 'tenant-1' }],
      settledAt: START,
    });
    const retiredLane = await Sequence.findOne({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
    }).lean();
    await Sequence.deleteOne({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      retiredAt: START,
    });
    releaseDistinct();
    await expect(enqueue).rejects.toThrow('lane writer lease was lost');
    distinctSpy.mockRestore();

    const recreated = await remoteMethods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'recreated-lane-generation' }),
    );
    expect(recreated.turn.laneId).not.toBe(retiredLane?.laneId);

    await expect(remoteMethods.findQueuedTurnsNeedingDelivery()).resolves.toEqual([
      expect.objectContaining({ queuedTurnId: recreated.turn.queuedTurnId, status: 'queued' }),
    ]);
    await expect(
      Turn.findOne({ clientRequestId: 'stale-writer-after-delete' }).lean(),
    ).resolves.toMatchObject({ status: 'cancelled', deliveryState: 'retired' });
  });

  it('terminalizes an obsolete claimed row before a recreated lane can continue', async () => {
    const obsolete = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'obsolete-lane-claim' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: obsolete.turn.queuedTurnId,
      deliveryKey: 'delivery-obsolete-lane',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: obsolete.turn.queuedTurnId,
      deliveryKey: 'delivery-obsolete-lane',
      scheduledAt: START,
    });
    await methods.claimNextAgentQueuedTurn(
      claimInput(obsolete.turn.queuedTurnId, { claimId: 'delivery-obsolete-lane' }),
    );
    await Sequence.deleteOne({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
    });
    const successor = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'recreated-lane-successor' }),
    );
    expect(successor.turn.sequence).toBeGreaterThan(obsolete.turn.sequence);
    expect(successor.turn.laneId).not.toBe(obsolete.turn.laneId);

    await expect(
      methods.beginAgentQueuedTurnAdmission({
        ...claimInput(obsolete.turn.queuedTurnId, { claimId: 'delivery-obsolete-lane' }),
        admissionId: 'delivery-obsolete-lane',
        startedAt: LATER,
      }),
    ).resolves.toMatchObject({
      outcome: 'retired',
      turn: {
        status: 'cancelled',
        terminalReceipt: { failure: { code: 'LANE_RETIRED' } },
      },
    });
    await expect(
      methods.claimNextAgentQueuedTurn(
        claimInput(successor.turn.queuedTurnId, {
          claimId: 'delivery-successor',
          now: LATER,
          leaseUntil: new Date(LATER.getTime() + 60_000),
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'acquired' });
  });

  it('expires deletion fences after the bounded stale-writer safety window', async () => {
    await methods.prepareAgentQueuedTurnConversationDeletion({
      user,
      targets: [{ conversationId: 'never-queued', tenantId: 'tenant-1' }],
      settledAt: START,
    });

    await expect(
      Sequence.findOne({ user, tenantId: 'tenant-1', conversationId: 'never-queued' }).lean(),
    ).resolves.toMatchObject({
      retiredAt: START,
      expiresAt: new Date(START.getTime() + 24 * 60 * 60_000),
    });
  });

  it('retires a terminal source when its published delivery receipt has expired', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'expired-delivery' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-expired',
    });
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-expired',
      scheduledAt: START,
    });
    await methods.cancelAgentQueuedTurn({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      settledAt: LATER,
    });

    await expect(
      methods.beginAgentQueuedTurnMissingDeliveryRetirement({
        deliveryKey: 'delivery-expired',
      }),
    ).resolves.toBe(true);
    await expect(
      methods.markAgentQueuedTurnMissingDeliveryRetired({ deliveryKey: 'delivery-expired' }),
    ).resolves.toBe(true);
    await expect(Turn.findById(queued.turn.queuedTurnId).lean()).resolves.toMatchObject({
      status: 'cancelled',
      deliveryState: 'retired',
    });
  });

  it('does not infer delivery absence while publication can still cross the probe', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'publication-races-absence' }),
    );
    await methods.reserveAgentQueuedTurnDelivery({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-publication-race',
    });
    await methods.cancelAgentQueuedTurn({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      settledAt: START,
    });

    await expect(
      methods.beginAgentQueuedTurnMissingDeliveryRetirement({
        deliveryKey: 'delivery-publication-race',
      }),
    ).resolves.toBe(false);
    await methods.markQueuedTurnScheduled({
      user,
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      queuedTurnId: queued.turn.queuedTurnId,
      deliveryKey: 'delivery-publication-race',
      scheduledAt: LATER,
    });
    await expect(
      methods.beginAgentQueuedTurnMissingDeliveryRetirement({
        deliveryKey: 'delivery-publication-race',
      }),
    ).resolves.toBe(true);
    await expect(Turn.findById(queued.turn.queuedTurnId).lean()).resolves.toMatchObject({
      deliveryState: 'retiring',
    });
  });
});

describe('queued turn precedence', () => {
  const scope = () => ({ user, tenantId: 'tenant-1', conversationId: 'conversation-1' });
  const precedence = () => ({
    userId: user.toString(),
    tenantId: 'tenant-1',
    conversationId: 'conversation-1',
  });
  const pending = (now = START) => methods.hasPendingAgentQueuedTurn({ ...precedence(), now });

  it('answers false for a conversation without queued turns', async () => {
    await expect(pending()).resolves.toBe(false);
  });

  it('reports a due queued head only inside its exact owner scope', async () => {
    await methods.enqueueAgentQueuedTurn(enqueueInput());

    await expect(pending()).resolves.toBe(true);
    await expect(
      methods.hasPendingAgentQueuedTurn({ ...precedence(), tenantId: 'tenant-2', now: START }),
    ).resolves.toBe(false);
    await expect(
      methods.hasPendingAgentQueuedTurn({ ...precedence(), tenantId: undefined, now: START }),
    ).resolves.toBe(false);
    await expect(
      methods.hasPendingAgentQueuedTurn({
        ...precedence(),
        userId: new mongoose.Types.ObjectId().toString(),
        now: START,
      }),
    ).resolves.toBe(false);
    await expect(
      methods.hasPendingAgentQueuedTurn({ ...precedence(), userId: 'not-an-id', now: START }),
    ).resolves.toBe(false);
    await expect(
      methods.hasPendingAgentQueuedTurn({ ...precedence(), conversationId: 'other', now: START }),
    ).resolves.toBe(false);
  });

  it('does not report a head that is not yet available', async () => {
    await methods.enqueueAgentQueuedTurn(enqueueInput({ availableAt: LATER }));

    await expect(pending()).resolves.toBe(false);
    await expect(pending(LATER)).resolves.toBe(true);
  });

  it('bounds an admitting claim by its lease and stops at admission', async () => {
    const first = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.enqueueAgentQueuedTurn(enqueueInput({ clientRequestId: 'second' }));
    const claimed = await methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId));
    expect(claimed.outcome).toBe('acquired');

    await expect(pending()).resolves.toBe(true);
    /** A lease that outlived its owner fences the lane for recovery, so the
     * successor behind it cannot be admitted next either. */
    await expect(pending(new Date(LATER.getTime() + 1))).resolves.toBe(false);

    await Turn.updateOne(
      { _id: first.turn.queuedTurnId },
      {
        $set: { status: 'admitted' },
        $unset: { claimId: 1, claimBy: 1, claimUntil: 1, admissionSlot: 1, activeSlot: 1 },
      },
    );
    await expect(pending()).resolves.toBe(true);
    await Turn.updateMany({}, { $set: { status: 'admitted' } });
    await expect(pending()).resolves.toBe(false);
  });

  it('does not wait on a dead head awaiting dismissal or on a quarantined admission', async () => {
    const first = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.enqueueAgentQueuedTurn(enqueueInput({ clientRequestId: 'second' }));
    await methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId));
    await methods.releaseAgentQueuedTurn({
      ...scope(),
      queuedTurnId: first.turn.queuedTurnId,
      claimId: 'claim-1',
      claimBy: 'worker-1',
      disposition: 'dead',
      settledAt: START,
      failure: { code: 'PREDECESSOR_ABORTED', message: 'review this turn' },
    });

    await expect(pending()).resolves.toBe(false);

    await methods.cancelAgentQueuedTurn({
      ...scope(),
      queuedTurnId: first.turn.queuedTurnId,
      settledAt: START,
    });
    await expect(pending()).resolves.toBe(true);

    await Turn.updateOne(
      { _id: first.turn.queuedTurnId },
      {
        $set: {
          status: 'dead',
          terminalReceipt: {
            outcome: 'dead',
            settledAt: START,
            failure: { code: 'ADMISSION_INDETERMINATE', message: 'owner disappeared' },
          },
        },
      },
    );
    await expect(pending()).resolves.toBe(false);
  });

  /** Runs `transition` around the active-lane read: once it is issued and
   * `before` it executes, or `after` it has returned and before the blocker read. */
  function interleaveActiveLaneRead(
    transition: () => Promise<unknown>,
    when: 'before' | 'after' = 'before',
  ) {
    const find = Turn.find.bind(Turn);
    jest.spyOn(Turn, 'find').mockImplementationOnce((...args: Parameters<typeof find>) => {
      const query = find(...args);
      const exec = query.exec.bind(query);
      query.exec = async () => {
        if (when === 'before') {
          await transition();
          return exec();
        }
        const rows = await exec();
        await transition();
        return rows;
      };
      return query;
    });
  }

  async function deadHeadWithSuccessor() {
    const first = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.enqueueAgentQueuedTurn(enqueueInput({ clientRequestId: 'second' }));
    await methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId));
    await methods.releaseAgentQueuedTurn({
      ...scope(),
      queuedTurnId: first.turn.queuedTurnId,
      claimId: 'claim-1',
      claimBy: 'worker-1',
      disposition: 'dead',
      settledAt: START,
      failure: { code: 'PREDECESSOR_ABORTED', message: 'review this turn' },
    });
    return first.turn;
  }

  async function reservationBesideHead() {
    const first = await methods.enqueueAgentQueuedTurn(enqueueInput());
    return Turn.create({
      ...scope(),
      agentId: 'agent-1',
      parentMessageId: 'parent-1',
      clientRequestId: 'interrupted-reservation',
      fingerprint: 'x'.repeat(43),
      laneId: first.turn.laneId,
      activeSlot: ((first.turn.activeSlot ?? 0) + 1) % 100,
      status: 'reserving',
      priority: false,
      text: 'repair me',
      attempts: 0,
      availableAt: START,
      deliveryState: 'pending',
    });
  }

  it('sees a claim that lands while the lane is being read', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(enqueueInput());
    interleaveActiveLaneRead(() =>
      methods.claimNextAgentQueuedTurn(claimInput(queued.turn.queuedTurnId)),
    );

    await expect(pending()).resolves.toBe(true);
    await expect(Turn.findById(queued.turn.queuedTurnId).lean()).resolves.toMatchObject({
      status: 'claimed',
    });
  });

  it('sees a released claim that is due again while the lane is being read', async () => {
    const queued = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.claimNextAgentQueuedTurn(claimInput(queued.turn.queuedTurnId));
    interleaveActiveLaneRead(() =>
      methods.releaseAgentQueuedTurn({
        ...scope(),
        queuedTurnId: queued.turn.queuedTurnId,
        claimId: 'claim-1',
        claimBy: 'worker-1',
        disposition: 'retry',
        availableAt: START,
      }),
    );

    await expect(pending()).resolves.toBe(true);
    await expect(Turn.findById(queued.turn.queuedTurnId).lean()).resolves.toMatchObject({
      status: 'queued',
    });
  });

  it('orders a priority dead row ahead of an earlier queued row', async () => {
    await methods.enqueueAgentQueuedTurn(enqueueInput());
    const interrupt = await methods.enqueueAgentQueuedTurn(
      enqueueInput({ clientRequestId: 'interrupt', priority: true }),
    );
    await methods.claimNextAgentQueuedTurn(claimInput(interrupt.turn.queuedTurnId));
    await methods.releaseAgentQueuedTurn({
      ...scope(),
      queuedTurnId: interrupt.turn.queuedTurnId,
      claimId: 'claim-1',
      claimBy: 'worker-1',
      disposition: 'dead',
      settledAt: START,
      failure: { code: 'PREDECESSOR_FAILED', message: 'review this turn' },
    });

    await expect(pending()).resolves.toBe(false);
  });

  it('still answers before startup has built the capacity index', async () => {
    await methods.enqueueAgentQueuedTurn(enqueueInput());
    await Turn.collection.dropIndex('agent_queued_turn_active_capacity');
    try {
      await expect(pending()).resolves.toBe(true);
    } finally {
      await Turn.createIndexes();
    }
  });

  it('does not wait on an unfinished reservation', async () => {
    await reservationBesideHead();

    await expect(pending()).resolves.toBe(false);
  });

  it.each(['before', 'after'] as const)(
    'sees a successor whose dead head is dismissed %s the lane read returns',
    async (when) => {
      const dead = await deadHeadWithSuccessor();
      await expect(pending()).resolves.toBe(false);
      interleaveActiveLaneRead(
        () =>
          methods.cancelAgentQueuedTurn({
            ...scope(),
            queuedTurnId: dead.queuedTurnId,
            settledAt: START,
          }),
        when,
      );

      await expect(pending()).resolves.toBe(true);
    },
  );

  it('sees a head whose reservation fence settles after the lane read returns', async () => {
    const reservation = await reservationBesideHead();
    interleaveActiveLaneRead(
      () =>
        Turn.updateOne(
          { _id: reservation._id, status: 'reserving' },
          { $set: { status: 'queued', sequence: 2 } },
        ),
      'after',
    );

    await expect(pending()).resolves.toBe(true);
  });

  it('sees a head whose expired claim is renewed after the lane read returns', async () => {
    const first = await methods.enqueueAgentQueuedTurn(enqueueInput());
    await methods.enqueueAgentQueuedTurn(enqueueInput({ clientRequestId: 'second' }));
    await methods.claimNextAgentQueuedTurn(claimInput(first.turn.queuedTurnId));
    const expired = new Date(LATER.getTime() + 1);
    await expect(pending(expired)).resolves.toBe(false);
    interleaveActiveLaneRead(
      () =>
        Turn.updateOne(
          { _id: first.turn.queuedTurnId, status: 'claimed' },
          { $set: { claimUntil: new Date(expired.getTime() + 60_000) } },
        ),
      'after',
    );

    await expect(pending(expired)).resolves.toBe(true);
  });

  it('reads blockers only for a due head', async () => {
    const find = jest.spyOn(Turn, 'find');
    const exists = jest.spyOn(Turn, 'exists');

    await expect(pending()).resolves.toBe(false);
    await methods.enqueueAgentQueuedTurn(enqueueInput({ availableAt: LATER }));
    find.mockClear();
    exists.mockClear();
    await expect(pending()).resolves.toBe(false);
    expect(find).toHaveBeenCalledTimes(1);
    expect(exists).not.toHaveBeenCalled();

    await expect(pending(LATER)).resolves.toBe(true);
    expect(find).toHaveBeenCalledTimes(2);
    expect(exists).toHaveBeenCalledTimes(1);
  });
});

describe('turns of a model-only chat', () => {
  const ephemeralRun = {
    endpoint: 'openAI',
    spec: 'fast',
    settings: { model: 'gpt-5', temperature: 0.2, promptPrefix: 'Be terse.' },
    ephemeralAgent: { web_search: true, mcp: ['docs'] },
    tools: ['web_search', 'execute_code'],
  };
  const reserved = () => ({
    queuedTurnId: new mongoose.Types.ObjectId().toString(),
    deliveryKey: `reserved-${counter}`,
  });

  it('stores the frozen run with the row and returns it on replay and claim', async () => {
    const input = enqueueInput({
      agentId: 'ephemeral',
      ephemeralRun,
      deliveryReservation: reserved(),
    });
    const { turn } = await methods.enqueueAgentQueuedTurn(input);
    expect(turn.ephemeralRun).toEqual(ephemeralRun);

    /** The snapshot is the server's, not the user's intent: a replay that
     * derived different settings still finds the same row. */
    const replay = await methods.enqueueAgentQueuedTurn({
      ...input,
      ephemeralRun: { ...ephemeralRun, settings: { model: 'gpt-5-mini' } },
    });
    expect(replay).toMatchObject({ replayed: true, turn: { ephemeralRun } });

    const claimed = await methods.claimNextAgentQueuedTurn(claimInput(turn.queuedTurnId));
    expect(claimed).toMatchObject({ outcome: 'acquired', claim: { ephemeralRun } });
  });

  it('refuses a run that does not name the tools it equipped', async () => {
    const { tools: _tools, ...untooled } = ephemeralRun;
    await expect(
      methods.enqueueAgentQueuedTurn(
        enqueueInput({
          agentId: 'ephemeral',
          ephemeralRun: untooled as typeof ephemeralRun,
          deliveryReservation: reserved(),
        }),
      ),
    ).rejects.toThrow('Agent queued turn ephemeral run is invalid');
  });

  it('refuses a model-only row that no versioned delivery was reserved for', async () => {
    await expect(
      methods.enqueueAgentQueuedTurn(enqueueInput({ agentId: 'ephemeral', ephemeralRun })),
    ).rejects.toThrow('Ephemeral runs require a versioned delivery reservation');
    await expect(Turn.countDocuments({})).resolves.toBe(0);
  });
});

it('refuses a session turn without a versioned delivery reservation', async () => {
  await expect(
    methods.enqueueAgentQueuedTurn(
      enqueueInput({
        sessionTarget: { document: new mongoose.Types.ObjectId().toString(), revision: null },
      }),
    ),
  ).rejects.toThrow('Session turns require a versioned delivery reservation');
  await expect(Turn.countDocuments({})).resolves.toBe(0);
});

describe('turns promoted from an unapplied steer', () => {
  const scope = () => ({ user, tenantId: 'tenant-1', conversationId: 'conversation-1' });
  const steerSource = { steerId: 'steer-1', clientSteerId: 'local-1', generationCreatedAt: 7_000 };
  const promotedInput = (overrides: Parameters<typeof enqueueInput>[0] = {}) =>
    enqueueInput({
      steerSource,
      deliveryReservation: {
        queuedTurnId: new mongoose.Types.ObjectId().toString(),
        deliveryKey: `reserved-${counter}`,
      },
      ...overrides,
    });

  it('writes the steer source with the row and marks ownership once, while the row can still run', async () => {
    const { turn } = await methods.enqueueAgentQueuedTurn(promotedInput());
    expect(turn.steerSource).toEqual(steerSource);
    const target = { ...scope(), queuedTurnId: turn.queuedTurnId };

    await expect(
      methods.confirmAgentQueuedTurnSourceHandoff({ ...target, at: START }),
    ).resolves.toBe(true);
    await expect(
      methods.confirmAgentQueuedTurnSourceHandoff({ ...target, at: LATER }),
    ).resolves.toBe(true);
    await expect(Turn.findById(turn.queuedTurnId).lean()).resolves.toMatchObject({
      steerSource: { ...steerSource, handoffAt: START },
    });
    await expect(
      methods.confirmAgentQueuedTurnSourceHandoff({ ...target, tenantId: 'tenant-2' }),
    ).resolves.toBe(false);
  });

  it('never marks ownership on an ordinary row or on one that already settled', async () => {
    const ordinary = await methods.enqueueAgentQueuedTurn(enqueueInput());
    const promoted = await methods.enqueueAgentQueuedTurn(
      promotedInput({ clientRequestId: 'promoted' }),
    );
    await methods.cancelAgentQueuedTurn({
      ...scope(),
      queuedTurnId: promoted.turn.queuedTurnId,
      settledAt: START,
    });

    for (const { turn } of [ordinary, promoted]) {
      await expect(
        methods.confirmAgentQueuedTurnSourceHandoff({
          ...scope(),
          queuedTurnId: turn.queuedTurnId,
        }),
      ).resolves.toBe(false);
    }
    await expect(Turn.findById(ordinary.turn.queuedTurnId).lean()).resolves.not.toHaveProperty(
      'steerSource',
    );
  });

  it('rejects a steer source without the generation that accepted it', async () => {
    await expect(
      methods.enqueueAgentQueuedTurn(
        promotedInput({ steerSource: { steerId: 'steer-1', clientSteerId: 'local-1' } as never }),
      ),
    ).rejects.toThrow('steer source requires its generation');
  });

  it('refuses a promoted row that no versioned delivery was reserved for', async () => {
    await expect(methods.enqueueAgentQueuedTurn(enqueueInput({ steerSource }))).rejects.toThrow(
      'Promoted steers require a versioned delivery reservation',
    );
    await expect(Turn.countDocuments({})).resolves.toBe(0);
  });

  describe('generation lineage', () => {
    const lineage = (generationCreatedAt: number) =>
      methods.getAgentQueuedTurnGenerationLineage({ ...scope(), generationCreatedAt });

    it('answers null for a generation no queued turn is tied to', async () => {
      await methods.enqueueAgentQueuedTurn(enqueueInput({ expectedPredecessorCreatedAt: 1_000 }));

      await expect(lineage(2_000)).resolves.toBeNull();
    });

    it('answers the lineage of turns queued directly against the generation', async () => {
      await methods.enqueueAgentQueuedTurn(enqueueInput({ expectedPredecessorCreatedAt: 1_000 }));

      await expect(lineage(1_000)).resolves.toEqual({
        parentMessageId: 'parent-1',
        expectedPredecessorCreatedAt: 1_000,
      });
      await expect(
        methods.getAgentQueuedTurnGenerationLineage({
          ...scope(),
          conversationId: 'other',
          generationCreatedAt: 1_000,
        }),
      ).resolves.toBeNull();
    });

    it('answers a root admission lineage, which has a parent and no epoch', async () => {
      const ran = await methods.enqueueAgentQueuedTurn(enqueueInput());
      await Turn.updateOne(
        { _id: ran.turn.queuedTurnId },
        {
          $set: {
            status: 'admitted',
            terminalReceipt: {
              outcome: 'admitted',
              settledAt: START,
              generationCreatedAt: 2_000,
              rootPredecessor: true,
            },
          },
          $unset: { activeSlot: 1 },
        },
      );

      await expect(lineage(2_000)).resolves.toEqual({ parentMessageId: 'parent-1' });
    });

    it('prefers the lineage the generation was admitted from', async () => {
      const ran = await methods.enqueueAgentQueuedTurn(
        enqueueInput({ expectedPredecessorCreatedAt: 1_000 }),
      );
      await methods.enqueueAgentQueuedTurn(
        enqueueInput({
          clientRequestId: 'queued-against-the-run',
          parentMessageId: 'parent-2',
          expectedPredecessorCreatedAt: 2_000,
        }),
      );
      await Turn.updateOne(
        { _id: ran.turn.queuedTurnId },
        {
          $set: {
            status: 'admitted',
            terminalReceipt: { outcome: 'admitted', settledAt: START, generationCreatedAt: 2_000 },
          },
          $unset: { activeSlot: 1 },
        },
      );

      await expect(lineage(2_000)).resolves.toEqual({
        parentMessageId: 'parent-1',
        expectedPredecessorCreatedAt: 1_000,
      });
    });
  });
});
