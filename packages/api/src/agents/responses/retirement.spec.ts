import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  createResponseStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import type { ResponseStorage, ResponseOwner, StoredResponseRecord } from '@librechat/data-schemas';
import {
  createResponseCompletion,
  createResponseExecutionRelease,
  createResponseExecutionConfirmation,
} from './completion';
import { buildPendingBackgroundResponse, createBackgroundResponseService } from './background';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { enrollAgentExecution } from '../remote/lifecycle';
import { createResponseRetirement } from './retirement';

const owner = { userId: new mongoose.Types.ObjectId().toString(), tenantId: 'stop-tenant' };
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run(owner, work);
let mongo: MongoMemoryReplSet;
let storage: ResponseStorage;
let jobs: GenerationJobManagerClass;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  storage = createResponseStorage(mongoose);
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.StoredResponse.deleteMany({});
    await mongoose.models.ResponseScope?.deleteMany({});
  });
  await scoped(async () => {
    await mongoose.models.User.deleteMany({});
    await mongoose.models.User.create({
      _id: owner.userId,
      tenantId: owner.tenantId,
      email: 'stop-owner@example.com',
      provider: 'local',
    });
  });
  jobs = new GenerationJobManagerClass();
  jobs.configure({
    jobStore: new InMemoryJobStore(),
    eventTransport: new InMemoryEventTransport(),
  });
  jobs.initialize();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await jobs.destroy();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function fixture(principal: ResponseOwner = owner, retainTerminalPersistence = true) {
  const responseId = 'resp_running_stop';
  const execution = await enrollAgentExecution(
    {
      runId: responseId,
      userId: principal.userId,
      conversationId: 'conversation',
      agentId: 'agent',
      protocol: 'responses',
      ...(retainTerminalPersistence ? { retainTerminalPersistence: true as const } : {}),
      isPrincipalActive: async () => true,
    },
    { manager: jobs },
  );
  const reserved = await storage.reserve({
    ...principal,
    responseId,
    requestKey: 'original-request',
    fingerprint: 'original',
    agentId: 'agent',
    sourceKeyId: 'original-key',
    conversationId: 'conversation',
    parentMessageId: 'root',
    requestJSON: JSON.stringify({ model: 'agent', input: 'Test', background: true, store: true }),
  });
  if (!reserved.ok) throw new Error('Reservation failed');
  const running = await storage.publish(principal, responseId, 0, {
    status: 'in_progress',
    generationCreatedAt: execution.createdAt,
    responseJSON: JSON.stringify({
      ...buildPendingBackgroundResponse(reserved.record),
      status: 'in_progress',
    }),
  });
  if (!running.ok) throw new Error('Publication failed');
  await execution.beginProviderExecution();
  const completion = createResponseCompletion({
    storage,
    cleanupCheckpoint: async () => {},
    confirmExecution: createResponseExecutionConfirmation(jobs),
    releaseExecution: createResponseExecutionRelease(jobs),
  });
  const retire = createResponseRetirement({
    storage,
    jobs,
    recoverTerminal: completion.finish,
  });
  /** Force the live failure ordering: provider settles before abort's chat publication. */
  const abort = jobs.abortJob.bind(jobs);
  jest.spyOn(jobs, 'abortJob').mockImplementationOnce((id, options) =>
    abort(id, {
      ...options,
      beforePublish: async (result) => {
        expect(execution.signal.aborted).toBe(true);
        await execution.settle();
        expect((await jobs.getJob(id))?.metadata.providerDrained).toBe(true);
        await options?.beforePublish?.(result);
      },
    }),
  );
  return { execution, responseId, retire, completion };
}

it('signals and drains a prepared result through public Stop before publishing cancellation', () =>
  scoped(async () => {
    const f = await fixture();
    const running = (await storage.read(owner, f.responseId))!;
    const proposed = { ...buildPendingBackgroundResponse(running), status: 'completed' as const };
    await f.completion.prepare(running, {
      ...f.execution.getPersistenceIdentity(),
      status: 'completed',
      responseJSON: JSON.stringify(proposed),
    });
    expect((await storage.read(owner, f.responseId))?.pendingTerminal).toBeUndefined();
    const cancel = jest.fn(async (record: StoredResponseRecord) => {
      expect(record.cancellationRequestedAt).toEqual(expect.any(Number));
      expect(await f.retire(record, record.responseId)).toBe('stopped');
    });
    const service = createBackgroundResponseService({
      storage,
      authorize: async () => true,
      resolveContinuation: async () => ({
        conversationId: running.conversationId,
        parentMessageId: running.parentMessageId,
      }),
      enqueue: async () => {},
      observe: async () => {
        throw new Error('Prepared cancellation must use its completion owner');
      },
      recoverTerminal: f.completion.finish,
      cancel,
    });
    expect(await service.cancel(owner, f.responseId)).toMatchObject({
      ok: true,
      response: { status: 'cancelled' },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect((await storage.read(owner, f.responseId))?.preparedTerminal).toBeUndefined();
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
  }));

it('retains a running Stop after provider drain until canonical cancellation releases it with default cleanup', () =>
  scoped(async () => {
    const f = await fixture();
    const publishChat = jest.spyOn(jobs, 'publishTerminalClaim');
    const stage = storage.stageTerminal.bind(storage);
    jest.spyOn(storage, 'stageTerminal').mockImplementationOnce(async (...args) => {
      expect(await jobs.getJob(f.responseId)).toMatchObject({
        status: 'aborted',
        createdAt: f.execution.createdAt,
        metadata: { providerDrained: true, terminalPersistencePending: true },
      });
      expect(await storage.read(owner, f.responseId)).toMatchObject({
        status: 'in_progress',
        cancellationRequestedAt: expect.any(Number),
      });
      return stage(...args);
    });
    expect(await f.retire(owner, f.responseId)).toBe('stopped');
    expect(publishChat).not.toHaveBeenCalled();
    expect((await storage.read(owner, f.responseId))?.status).toBe('cancelled');
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
    expect(await f.retire(owner, f.responseId)).toBe('stopped');
  }));

it('drains expired work through metadata identity without publishing private cancellation output', () =>
  scoped(async () => {
    const f = await fixture();
    await mongoose.models.StoredResponse.updateOne(
      { responseId: f.responseId },
      {
        $set: { expiredAt: new Date(Date.now() - 1) },
      },
    );
    expect(await storage.read(owner, f.responseId)).toBeNull();
    const stage = jest.spyOn(storage, 'stageTerminal');
    const release = jest.spyOn(jobs, 'finishProviderTerminalPersistence');
    expect(await f.retire(owner, f.responseId)).toBe('stopped');
    expect(stage).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(f.execution.signal.aborted).toBe(true);
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
    expect(await storage.read(owner, f.responseId)).toBeNull();
  }));

it('keeps drained Stop proof through canonical receipt failure and retry without executing again', () =>
  scoped(async () => {
    const f = await fixture();
    jest.spyOn(storage, 'stageTerminal').mockRejectedValue(new Error('receipt unavailable'));
    await expect(f.retire(owner, f.responseId)).rejects.toThrow('receipt unavailable');
    expect(await jobs.getJob(f.responseId)).toMatchObject({
      status: 'aborted',
      metadata: { providerDrained: true, terminalPersistencePending: true },
    });
    jest.mocked(storage.stageTerminal).mockRestore();
    expect(await f.retire(owner, f.responseId)).toBe('stopped');
    expect((await storage.read(owner, f.responseId))?.status).toBe('cancelled');
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
  }));

it('drains through the retained journal after conversation erasure closes admission', () =>
  scoped(async () => {
    const f = await fixture();
    createModels(mongoose);
    await mongoose.models.Conversation.create({
      conversationId: 'conversation',
      user: owner.userId,
      tenantId: owner.tenantId,
      endpoint: 'agents',
    });
    const db = createMethods(mongoose);
    await db.deleteConvos(
      owner.userId,
      { conversationId: 'conversation' },
      {
        beforeDelete: async () => {
          expect(await storage.read(owner, f.responseId)).toBeNull();
          expect(await storage.readCleanupIdentity(owner, f.responseId)).toMatchObject({
            retirement: 'conversation_deleted',
          });
          expect(
            (
              await mongoose.models.StoredResponse.findOne({
                userId: owner.userId,
                responseId: f.responseId,
              }).lean<StoredResponseRecord>()
            )?.cancellationRequestedAt,
          ).toEqual(expect.any(Number));
          expect(await f.retire(owner, f.responseId)).toBe('stopped');
        },
      },
    );
    expect(await storage.read(owner, f.responseId)).toBeNull();
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
  }));

it('cleans a scope closed inside the outer drain callback without recursively aborting or publishing', () =>
  scoped(async () => {
    const f = await fixture();
    createModels(mongoose);
    await mongoose.models.Conversation.create({
      conversationId: 'conversation',
      user: owner.userId,
      tenantId: owner.tenantId,
      endpoint: 'agents',
    });
    const db = createMethods(mongoose);
    await jobs.updateMetadata(
      f.responseId,
      { checkpointNamespace: 'scope-drain', responseCheckpointConfigJSON: '{"type":"memory"}' },
      f.execution.createdAt,
    );
    const cleanup = jest.fn(async () => {
      expect((await jobs.getJob(f.responseId))?.metadata.providerDrained).toBe(true);
    });
    const retire = createResponseRetirement({
      storage,
      jobs,
      cleanupCheckpoint: cleanup,
      recoverTerminal: f.completion.finish,
    });
    jest
      .mocked(jobs.abortJob)
      .mockReset()
      .mockImplementationOnce((id, options) =>
        GenerationJobManagerClass.prototype.abortJob.call(jobs, id, {
          ...options,
          beforePublish: async (result) => {
            await f.execution.settle();
            await expect(
              db.deleteConvos(
                owner.userId,
                { conversationId: 'conversation' },
                {
                  beforeDelete: async () => {
                    throw new Error('Erasure interrupted after closure');
                  },
                },
              ),
            ).rejects.toThrow('Erasure interrupted after closure');
            await options?.beforePublish?.(result);
          },
        }),
      );
    expect(await retire(owner, f.responseId)).toBe('stopped');
    expect(jobs.abortJob).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalled();
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
    expect(await storage.read(owner, f.responseId)).toBeNull();
    const stored = await mongoose.models.StoredResponse.findOne({
      userId: owner.userId,
      responseId: f.responseId,
    }).lean<StoredResponseRecord>();
    expect(stored?.status).toBe('in_progress');
    expect(stored?.pendingTerminal).toBeUndefined();
  }));

it('does not relabel an already-completed provider as cancelled before its canonical publication', () =>
  scoped(async () => {
    const f = await fixture();
    await f.execution.settle();
    const stage = jest.spyOn(storage, 'stageTerminal');
    expect(await f.retire(owner, f.responseId)).toBe('pending');
    expect(stage).not.toHaveBeenCalled();
    expect((await jobs.getJob(f.responseId))?.status).toBe('complete');
    expect((await storage.read(owner, f.responseId))?.status).toBe('in_progress');
  }));

it('repeated Stop recovers a running runtime receipt failure without a paused review or a new execution', () =>
  scoped(async () => {
    const f = await fixture();
    await storage.requestCancellation(owner, f.responseId, Date.now());
    await jobs.abortJob(f.responseId, {
      expectedCreatedAt: f.execution.createdAt,
      awaitProviderDrain: true,
      retainTerminalPersistence: true,
    });
    const identity = await f.execution.confirmTerminalIdentity();
    expect(identity.outcome).toBe('aborted');
    const record = (await storage.read(owner, f.responseId))!;
    expect(record.review).toBeUndefined();
    jest.spyOn(storage, 'stageTerminal').mockRejectedValueOnce(new Error('runtime receipt failed'));
    await expect(
      f.completion.stageAndFinish(record, {
        ...identity,
        status: 'cancelled',
        responseJSON: JSON.stringify({
          ...buildPendingBackgroundResponse(record),
          status: 'cancelled',
        }),
      }),
    ).rejects.toThrow('runtime receipt failed');
    expect((await storage.read(owner, f.responseId))?.pendingTerminal).toBeUndefined();
    expect((await jobs.getJob(f.responseId))?.metadata.terminalPersistencePending).toBe(true);
    expect(await f.retire(owner, f.responseId)).toBe('stopped');
    expect((await storage.read(owner, f.responseId))?.status).toBe('cancelled');
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
  }));

it.each([
  { by: 'the same run', counts: true },
  { by: 'another run', counts: false },
])('a Stop that finds an end saved by $by between its read and its write', ({ counts }) =>
  scoped(async () => {
    const f = await fixture();
    /* The provider is not drained yet when the abort asks, so the Stop writes only afterwards. */
    jest
      .mocked(jobs.abortJob)
      .mockReset()
      .mockImplementationOnce((id, options) =>
        GenerationJobManagerClass.prototype.abortJob.call(jobs, id, {
          ...options,
          beforePublish: async () => {
            await f.execution.settle();
          },
        }),
      );
    const stage = storage.stageTerminal.bind(storage);
    jest.spyOn(storage, 'stageTerminal').mockImplementationOnce(async (...args) => {
      const record = (await storage.read(owner, f.responseId))!;
      const saved = {
        ...args[3],
        responseJSON: JSON.stringify({
          ...buildPendingBackgroundResponse(record),
          status: 'cancelled',
          usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
        }),
      };
      if (counts) expect((await stage(owner, f.responseId, args[2], saved)).ok).toBe(true);
      else
        await mongoose.models.StoredResponse.updateOne(
          { responseId: f.responseId },
          {
            $set: { pendingTerminal: { ...saved, providerExecutionId: 'another-run' } },
            $inc: { revision: 1 },
          },
        );
      return stage(...args);
    });
    if (!counts) {
      await expect(f.retire(owner, f.responseId)).rejects.toThrow('receipt conflicted');
      return;
    }
    expect(await f.retire(owner, f.responseId)).toBe('stopped');
    const ended = (await storage.read(owner, f.responseId))!;
    expect(ended.status).toBe('cancelled');
    expect(JSON.parse(ended.responseJSON!).usage.total_tokens).toBe(18);
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
  }),
);

it('preserves ordinary abort publication and default cleanup when retention is not requested', () =>
  scoped(async () => {
    const f = await fixture(owner, false);
    const publishChat = jest.spyOn(jobs, 'publishTerminalClaim');
    expect(await jobs.abortJob(f.responseId, { awaitProviderDrain: true })).toMatchObject({
      success: true,
      finalEvent: { aborted: true },
    });
    expect(publishChat).toHaveBeenCalledTimes(1);
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
    await expect(f.execution.confirmTerminalIdentity()).rejects.toThrow(
      'terminal settlement could not be confirmed',
    );
  }));

it('rejects retained abort on unsupported stores before changing the owned generation', () =>
  scoped(async () => {
    const f = await fixture();
    Object.defineProperty(jobs.getJobStore(), 'providerTerminalPersistence', {
      value: false,
      configurable: true,
    });
    await expect(f.retire(owner, f.responseId)).rejects.toThrow('barrier is unavailable');
    expect((await jobs.getJob(f.responseId))?.status).toBe('running');
    expect(f.execution.signal.aborted).toBe(false);
    Object.defineProperty(jobs.getJobStore(), 'providerTerminalPersistence', { value: true });
    await f.execution.settle();
  }));

it('releases retained provider proof through the complete fallback recovery', () =>
  scoped(async () => {
    const f = await fixture();
    const retire = createResponseRetirement({ storage, jobs, cleanupCheckpoint: async () => {} });
    expect(await retire(owner, f.responseId)).toBe('stopped');
    expect((await storage.read(owner, f.responseId))?.status).toBe('cancelled');
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
    expect(await retire(owner, f.responseId)).toBe('stopped');
  }));

it('keeps the fallback retention barrier until failed checkpoint cleanup is retried', () =>
  scoped(async () => {
    const f = await fixture();
    await f.execution.settle();
    const record = (await storage.read(owner, f.responseId))!;
    const job = (await jobs.getJob(f.responseId))!;
    const receipt = {
      generationCreatedAt: f.execution.createdAt,
      providerExecutionId: job.metadata.providerExecutionId!,
      ownerId: job.metadata.providerExecutionOwnerId,
      status: 'completed' as const,
      responseJSON: JSON.stringify({
        ...buildPendingBackgroundResponse(record),
        status: 'completed',
      }),
      checkpointNamespace: 'owned-scope',
      checkpointConfigJSON: '{"pinned":true}',
    };
    expect(
      (await storage.stageTerminal(owner, f.responseId, { execution: record }, receipt)).ok,
    ).toBe(true);
    const cleanup = jest.fn(async () => {});
    cleanup.mockRejectedValueOnce(new Error('checkpoint unavailable'));
    const retire = createResponseRetirement({ storage, jobs, cleanupCheckpoint: cleanup });
    await expect(retire(owner, f.responseId)).rejects.toThrow('checkpoint unavailable');
    expect((await jobs.getJob(f.responseId))?.metadata.terminalPersistencePending).toBe(true);
    expect((await storage.read(owner, f.responseId))?.pendingTerminal).toEqual(receipt);
    expect(await retire(owner, f.responseId)).toBe('stopped');
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(await jobs.getJob(f.responseId)).toBeUndefined();
  }));

it.each(['owner', 'conversation'] as const)(
  'drains a retained provider after %s erasure without an expiry deadline',
  (kind) =>
    scoped(async () => {
      const f = await fixture();
      const db = createMethods(mongoose);
      if (kind === 'owner') await db.deleteUserById(owner.userId);
      else await db.deleteConvos(owner.userId, { conversationId: 'conversation' });
      expect(await storage.read(owner, f.responseId)).toBeNull();
      const job = (await jobs.getJob(f.responseId))!;
      expect(
        await storage.readCleanupIdentity(owner, f.responseId, {
          ...owner,
          responseId: f.responseId,
          agentId: 'agent',
          conversationId: 'conversation',
          generationCreatedAt: job.createdAt,
        }),
      ).toMatchObject({ retirement: kind === 'owner' ? 'owner_deleted' : 'conversation_deleted' });
      expect(await f.retire(owner, f.responseId)).toBe('stopped');
      expect(await jobs.getJob(f.responseId)).toBeUndefined();
      expect(await storage.read(owner, f.responseId)).toBeNull();
    }),
);

it.each([null, ''])(
  'retires and releases real provider state for legacy persisted tenant %p',
  async (tenantId) => {
    const principal = { userId: new mongoose.Types.ObjectId().toString() };
    await tenantStorage.run(principal, async () => {
      await mongoose.models.User.create({
        _id: principal.userId,
        email: 'legacy-stop@example.com',
        provider: 'local',
      });
      const f = await fixture(principal);
      await mongoose.models.StoredResponse.collection.updateOne(
        { responseId: f.responseId, userId: principal.userId },
        { $set: { tenantId } },
      );
      const record = await storage.read(principal, f.responseId);
      expect(record?.tenantId).toBe(tenantId);
      expect((await jobs.getJob(f.responseId))?.metadata.tenantId).toBeUndefined();
      expect(await f.retire(principal, f.responseId)).toBe('stopped');
      expect((await storage.read(principal, f.responseId))?.status).toBe('cancelled');
      expect(await jobs.getJob(f.responseId)).toBeUndefined();
      expect(await f.retire(principal, f.responseId)).toBe('stopped');
    });
  },
);

describe('a refused delivery', () => {
  const error = { type: 'invalid_request' as const, code: 'refused', message: 'Refused.' };
  const read = async () => (await storage.read(owner, 'resp_refused'))!;
  async function queued(): Promise<StoredResponseRecord> {
    const reserved = await storage.reserve({
      ...owner,
      responseId: 'resp_refused',
      requestKey: 'refused-request',
      fingerprint: 'refused',
      agentId: 'agent',
      sourceKeyId: 'original-key',
      conversationId: 'conversation',
      parentMessageId: 'root',
      requestJSON: JSON.stringify({ model: 'agent', input: 'Test', background: true, store: true }),
    });
    if (!reserved.ok) throw new Error('Reservation failed');
    return reserved.record;
  }

  it('ends as failed without recording a Stop', () =>
    scoped(async () => {
      const record = await queued();
      const retire = createResponseRetirement({ storage, jobs });
      expect(await retire(owner, 'resp_refused', undefined, { record, error })).toBe('stopped');
      const ended = await read();
      expect(ended.status).toBe('failed');
      expect(ended.cancellationRequestedAt).toBeUndefined();
      expect(JSON.parse(ended.responseJSON!)).toMatchObject({ status: 'failed', error });
    }));

  it('gives way to a Stop that was recorded before', () =>
    scoped(async () => {
      const record = await queued();
      await storage.requestCancellation(owner, 'resp_refused', 1);
      const retire = createResponseRetirement({ storage, jobs });
      await retire(owner, 'resp_refused', undefined, { record, error });
      expect((await read()).status).toBe('cancelled');
      expect(JSON.parse((await read()).responseJSON!).error ?? null).toBeNull();
    }));

  it('gives way to a Stop recorded between its read and its write', () =>
    scoped(async () => {
      const record = await queued();
      const publish = storage.publish.bind(storage);
      jest.spyOn(storage, 'publish').mockImplementationOnce(async (...args) => {
        await storage.requestCancellation(owner, 'resp_refused', 1);
        return publish(...args);
      });
      const retire = createResponseRetirement({ storage, jobs });
      await expect(retire(owner, 'resp_refused', undefined, { record, error })).rejects.toThrow(
        'changed while it was ended',
      );
      await retire(owner, 'resp_refused', undefined, { record, error });
      expect((await read()).status).toBe('cancelled');
    }));

  it('gives way to a Stop recorded while its job is being stopped', () =>
    scoped(async () => {
      const f = await fixture();
      const record = (await storage.read(owner, f.responseId))!;
      const stage = storage.stageTerminal.bind(storage);
      jest.spyOn(storage, 'stageTerminal').mockImplementationOnce(async (...args) => {
        await storage.requestCancellation(owner, f.responseId, 1);
        return stage(...args);
      });
      expect(await f.retire(owner, f.responseId, undefined, { record, error })).toBe('stopped');
      expect((await storage.read(owner, f.responseId))?.status).toBe('cancelled');
    }));

  it('frees the hold of the decision it was given for, not of one saved since', () =>
    scoped(async () => {
      const f = await fixture();
      const record = (await storage.read(owner, f.responseId))!;
      const deciding = (intentId: string): StoredResponseRecord => ({
        ...record,
        resume: {
          intentId,
          actionId: 'action',
          previousProviderExecutionId: 'before',
          providerExecutionId: intentId,
          fingerprint: intentId,
          resolutionJSON: '{}',
          state: 'reserved',
          reservedAt: 1,
        },
      });
      const releaseDecision = jest.fn(async (_record: StoredResponseRecord) => undefined);
      const retire = createResponseRetirement({ storage, jobs, releaseDecision });
      jest.spyOn(storage, 'read').mockResolvedValueOnce(deciding('newer'));

      const refused = { record: deciding('older'), error };
      expect(await retire(owner, f.responseId, undefined, refused)).toBe('stopped');

      expect(releaseDecision.mock.calls.map(([{ resume }]) => resume?.intentId)).toEqual(['older']);
    }));

  it.each([
    ['leaves a resumed run alone that did start', false],
    ['ends a resumed run that did start when its process is gone', true],
  ])('%s', (_name, lost) =>
    scoped(async () => {
      const f = await fixture();
      const saved = (await storage.read(owner, f.responseId))!;
      const started = (await jobs.getJob(f.responseId))!.metadata.providerExecutionStartedId!;
      const record: StoredResponseRecord = {
        ...saved,
        resume: {
          intentId: 'intent',
          actionId: 'action',
          previousProviderExecutionId: 'before',
          providerExecutionId: started,
          fingerprint: 'intent',
          resolutionJSON: '{}',
          state: 'admitted',
          reservedAt: 1,
        },
      };
      jest.spyOn(storage, 'read').mockResolvedValueOnce(record);
      const abort = jest.spyOn(jobs, 'abortJob');
      const refused = { record, error, lost };
      expect(await f.retire(owner, f.responseId, undefined, refused)).toBe('stopped');
      expect(abort).toHaveBeenCalledTimes(lost ? 1 : 0);
      expect((await storage.read(owner, f.responseId))?.status).toBe(
        lost ? 'failed' : 'in_progress',
      );
      await f.execution.settle();
    }),
  );

  describe('of a run whose process is gone, when the server that ends it dies too', () => {
    /** The lost run's job is still running, and its old owner can no longer write. */
    async function lostRun() {
      const f = await fixture();
      const getJob = jobs.getJob.bind(jobs);
      jest.spyOn(jobs, 'getJob').mockImplementation(async (id) => {
        const job = await getJob(id);
        return job && { ...job, metadata: { ...job.metadata, providerDrained: true } };
      });
      const end = async () => {
        const record = (await storage.read(owner, f.responseId))!;
        return f.retire(owner, f.responseId, undefined, { record, error, lost: true });
      };
      return { ...f, end };
    }
    const died = new Error('This server died');

    it.each(['completed', 'cancelled'])(
      'keeps the prepared answer as %s when the lost-run sweep aborts its running job',
      (status) =>
        scoped(async () => {
          const f = await lostRun();
          const running = (await storage.read(owner, f.responseId))!;
          await f.completion.prepare(running, {
            ...f.execution.getPersistenceIdentity(),
            status: 'completed',
            responseJSON: JSON.stringify({
              ...buildPendingBackgroundResponse(running),
              status: 'completed',
              output: [{ text: 'finished' }],
            }),
          });
          if (status === 'cancelled')
            await storage.requestCancellation(owner, f.responseId, Date.now());
          expect(await f.end()).toBe('stopped');
          const result = await storage.read(owner, f.responseId);
          expect(JSON.parse(result!.responseJSON!)).toMatchObject({
            status,
            output: [{ text: 'finished' }],
          });
        }),
    );

    it('has saved the end before the job ends, so that the next server finishes both', () =>
      scoped(async () => {
        const f = await lostRun();
        const abort = jobs.abortJob;
        jobs.abortJob = jest.fn().mockRejectedValueOnce(died);
        await expect(f.end()).rejects.toThrow(died);
        expect((await jobs.getJob(f.responseId))?.status).toBe('running');
        expect((await storage.read(owner, f.responseId))?.pendingTerminal?.status).toBe('failed');

        jobs.abortJob = abort;
        expect(await f.end()).toBe('stopped');
        const ended = (await storage.read(owner, f.responseId))!;
        expect(JSON.parse(ended.responseJSON!)).toMatchObject({ status: 'failed', error });
        expect(await jobs.getJob(f.responseId)).toBeUndefined();
      }));

    it('leaves an end that waits when it dies right after the job ended', () =>
      scoped(async () => {
        const f = await lostRun();
        const abort = jobs.abortJob;
        /** Everything the abort calls back is left out, and nothing after it runs. */
        jobs.abortJob = async (id, options) => {
          await abort(id, { ...options, beforePublish: undefined });
          throw died;
        };
        await expect(f.end()).rejects.toThrow(died);
        expect((await jobs.getJob(f.responseId))?.status).toBe('aborted');
        const waiting = (await storage.read(owner, f.responseId))!;
        expect(waiting.pendingTerminal?.status).toBe('failed');
        const ended = await f.completion.finish(waiting);
        expect(JSON.parse(ended.responseJSON!)).toMatchObject({ status: 'failed', error });
      }));
  });

  it('leaves a run alone that enrolled after the delivery was given up', () =>
    scoped(async () => {
      const f = await fixture();
      const running = (await storage.read(owner, f.responseId))!;
      const abort = jest.spyOn(jobs, 'abortJob');
      const { generationCreatedAt: _enrolled, ...record } = running;
      expect(await f.retire(owner, f.responseId, undefined, { record, error })).toBe('stopped');
      expect(abort).not.toHaveBeenCalled();
      expect(await storage.read(owner, f.responseId)).toEqual(running);
      await f.execution.settle();
    }));
});

describe('a run whose server is gone, where no job outlives it', () => {
  /** What the queue says when it gives up on a delivery that no job is left for. */
  const error = {
    type: 'invalid_request' as const,
    code: 'response_authority_changed',
    message: 'Refused.',
  };

  /** A run of the process `gone`, whose job went with its memory. */
  async function lost(claimKeyRun = jest.fn(async () => undefined)) {
    const f = await fixture();
    await mongoose.models.StoredResponse.updateOne(
      { responseId: f.responseId },
      { processId: 'gone' },
    );
    const retire = createResponseRetirement({
      storage,
      jobs,
      recoverTerminal: f.completion.finish,
      cleanupCheckpoint: async () => {},
      isProcessGone: async (processId) => processId === 'gone',
      claimKeyRun,
    });
    const read = async () => (await storage.read(owner, f.responseId))!;
    const restart = () => jobs.getJobStore().deleteJob(f.responseId);
    const pause = async () => {
      const running = await read();
      const providerExecutionId = f.execution.getPersistenceIdentity().providerExecutionId;
      const paused = await storage.publishReview(
        owner,
        f.responseId,
        { execution: running },
        f.execution.createdAt,
        {
          actionId: 'action',
          providerExecutionId,
          expiresAt: Date.now() + 60_000,
          partialResponseJSON: JSON.stringify({
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'So far' }] }],
          }),
        },
        running.responseJSON!,
      );
      if (!paused.ok) throw new Error('Review publication failed');
      return providerExecutionId;
    };
    return { ...f, retire, read, restart, pause, claimKeyRun };
  }

  it('ends it as cancelled for a cancel that arrives while it is being ended', () =>
    scoped(async () => {
      const f = await lost();
      await f.restart();
      const record = await f.read();
      const refusal = { record, error, lost: true };
      const publish = storage.publish.bind(storage);
      jest.spyOn(storage, 'publish').mockImplementationOnce(async (...args) => {
        await storage.requestCancellation(owner, f.responseId, Date.now());
        return publish(...args);
      });
      expect(await f.retire(owner, f.responseId, undefined, refusal)).toBe('pending');
      expect((await f.read()).status).toBe('in_progress');
      expect(await f.retire(owner, f.responseId, undefined, refusal)).toBe('stopped');
      expect((await f.read()).status).toBe('cancelled');
    }));

  it('leaves a response alone that waits for an approval, even for a cancel', () =>
    scoped(async () => {
      const f = await lost();
      await f.pause();
      await f.restart();
      expect((await f.read()).processId).toBeUndefined();
      // As a row would look whose pause was saved by a server that keeps the process on it.
      await mongoose.models.StoredResponse.updateOne(
        { responseId: f.responseId },
        { processId: 'gone' },
      );
      expect(await f.retire(owner, f.responseId)).toBe('pending');
      expect((await f.read()).status).toBe('requires_action');
    }));

  it.each([
    { label: 'had started again', started: true },
    { label: 'was still to start again', started: false },
  ])('keeps what an approved run wrote before its pause, when it $label', ({ started }) =>
    scoped(async () => {
      const f = await lost();
      const paused = await f.pause();
      const reserved = await storage.reserveResume(
        owner,
        f.responseId,
        {
          generationCreatedAt: f.execution.createdAt,
          intentId: 'intent',
          actionId: 'action',
          previousProviderExecutionId: paused,
          providerExecutionId: 'approved',
          fingerprint: 'decision',
          resolutionJSON: '{}',
          processId: 'gone',
        },
        Date.now(),
      );
      if (!reserved.ok) throw new Error('Resume reservation failed');
      if (started) {
        const admitted = await storage.admitResume(
          owner,
          f.responseId,
          'intent',
          f.execution.createdAt,
          'approved',
          reserved.record.responseJSON!,
          Date.now(),
          'gone',
        );
        if (!admitted.ok) throw new Error('Resume admission failed');
      }
      await f.restart();
      const refusal = { record: await f.read(), error };
      expect(await f.retire(owner, f.responseId, undefined, refusal)).toBe('stopped');
      // Its key run record says it still waits, until it is taken up to end with the response.
      expect(f.claimKeyRun).toHaveBeenCalledWith(owner.userId, f.responseId, 'gone');
      const ended = await f.read();
      expect(JSON.parse(ended.responseJSON!)).toMatchObject({
        status: 'failed',
        error: { code: 'execution_failed' },
        output: [{ content: [{ text: 'So far' }] }],
      });
    }),
  );
});

describe('accepted execution ids while approval takeover is reserved', () => {
  const cases = (['cancel', 'read'] as const).flatMap((op) =>
    (
      [
        { label: 'the response own id', kind: 'own', accepted: true },
        { label: 'the id after an approval', kind: 'approved', accepted: true },
        { label: 'an id of another response', kind: 'other', accepted: false },
        { label: 'a missing id', kind: 'missing', accepted: false },
      ] as const
    ).map((entry) => ({ op, ...entry })),
  );

  it.each(cases)('$op with $label (accepted=$accepted)', ({ op, kind, accepted }) =>
    scoped(async () => {
      const f = await fixture();
      const pausedId = f.execution.getPersistenceIdentity().providerExecutionId;
      const approvedId = 'approved-provider';
      const running = (await storage.read(owner, f.responseId))!;
      const paused = await storage.publishReview(
        owner,
        f.responseId,
        { execution: running },
        f.execution.createdAt,
        {
          actionId: 'action-one',
          providerExecutionId: pausedId,
          expiresAt: Date.now() + 60_000,
          partialResponseJSON: running.responseJSON!,
        },
        running.responseJSON!,
      );
      if (!paused.ok) throw new Error('Review publication failed');
      const reserved = await storage.reserveResume(
        owner,
        f.responseId,
        {
          generationCreatedAt: f.execution.createdAt,
          intentId: 'intent-one',
          actionId: 'action-one',
          previousProviderExecutionId: pausedId,
          providerExecutionId: approvedId,
          fingerprint: 'decision',
          resolutionJSON: '{}',
        },
        Date.now(),
      );
      if (!reserved.ok) throw new Error('Resume reservation failed');
      await jobs.updateMetadata(
        f.responseId,
        { checkpointNamespace: 'owned-scope' },
        f.execution.createdAt,
      );
      await jobs.abortJob(f.responseId, {
        expectedCreatedAt: f.execution.createdAt,
        awaitProviderDrain: true,
        retainTerminalPersistence: true,
      });
      const providerId = {
        own: pausedId,
        approved: approvedId,
        other: 'other-response-provider',
        missing: undefined,
      }[kind];
      const storedJob = (await jobs.getJobStore().getJob(f.responseId))!;
      storedJob.providerExecutionId = providerId;
      if (op === 'read') {
        const stopped = (await storage.requestCancellation(owner, f.responseId, Date.now()))!;
        const receipt = {
          generationCreatedAt: f.execution.createdAt,
          providerExecutionId: kind === 'approved' ? approvedId : pausedId,
          ownerId: storedJob.providerExecutionOwnerId,
          status: 'cancelled' as const,
          responseJSON: JSON.stringify({
            ...buildPendingBackgroundResponse(stopped),
            status: 'cancelled',
          }),
          checkpointNamespace: 'owned-scope',
        };
        const staged = await storage.stageTerminal(
          owner,
          f.responseId,
          { execution: stopped },
          receipt,
        );
        if (!staged.ok) throw new Error('Stage failed');
        const finished = await storage.finishTerminal(
          owner,
          f.responseId,
          staged.record.revision,
          receipt,
        );
        if (!finished.ok) throw new Error('Finish failed');
      }
      const retire = createResponseRetirement({
        storage,
        jobs,
        cleanupCheckpoint: async () => {},
        recoverTerminal: f.completion.finish,
      });
      const service = createBackgroundResponseService({
        storage,
        authorize: async () => true,
        resolveContinuation: async () => ({
          conversationId: running.conversationId,
          parentMessageId: running.parentMessageId,
        }),
        enqueue: async () => {},
        observe: async () => null,
        recoverTerminal: f.completion.finish,
        cancel: async (record) => {
          await retire(record, record.responseId);
        },
      });
      const otherOwner = {
        userId: new mongoose.Types.ObjectId().toString(),
        tenantId: owner.tenantId,
      };
      expect(
        await tenantStorage.run(otherOwner, () =>
          op === 'cancel'
            ? service.cancel(otherOwner, f.responseId)
            : service.retrieve(otherOwner, f.responseId),
        ),
      ).toEqual({ ok: false, status: 404, code: 'response_not_found' });
      if (op === 'cancel') {
        const finish = storage.finishTerminal.bind(storage);
        jest.spyOn(storage, 'finishTerminal').mockImplementationOnce(async (...args) => {
          await finish(...args);
          throw new Error('lost ack');
        });
      }
      const run = () =>
        op === 'cancel'
          ? service.cancel(owner, f.responseId)
          : service.retrieve(owner, f.responseId);
      if (accepted) {
        expect(await run()).toMatchObject({ ok: true, response: { status: 'cancelled' } });
        expect(await jobs.getJob(f.responseId)).toBeUndefined();
      } else if (op === 'cancel' && kind === 'missing') {
        expect(await run()).toMatchObject({ ok: true, response: { status: 'in_progress' } });
        expect((await storage.read(owner, f.responseId))?.status).toBe('requires_action');
        expect(await jobs.getJob(f.responseId)).toBeDefined();
      } else {
        await expect(run()).rejects.toThrow();
        expect(await jobs.getJob(f.responseId)).toBeDefined();
      }
    }),
  );
});
