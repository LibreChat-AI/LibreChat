import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Constants, Permissions, PermissionTypes } from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  createConnections,
  createSubscriptions,
  tenantStorage,
  fixedOccurrenceToken,
  createTriggerRuns,
} from '@librechat/data-schemas';
import type { IConversation, IScheduleRun } from '@librechat/data-schemas';
import type { EventProjectDeps, EventProjectRequest } from './events/project';
import type { StopGenerationDeps } from './stop';
import {
  admitEventProject,
  getInitializedAgentJobMetadata,
  restoreEventProject,
} from './events/project';
import { GenerationJobManager, GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createSchedulesService, recordExpiredScheduleApproval } from '~/schedules/service';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { createFixedDrainRecorder, fixedOccurrenceWrites } from '~/schedules/occurrence';
import { buildToolApprovalPayload } from '~/agents/hitl/__fixtures__/approval';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createTriggerExecutionContext } from './authority/context';
import { ensureEventTurnConversation } from '~/conversations/save';
import { buildPendingAction } from '~/agents/hitl/policy';
import { readChatTurnState } from '~/agents/chat/state';
import { asTurn } from '~/agents/chat/turn.helper';
import { stopGeneration } from './stop';

const database = new mongoose.Mongoose();
let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({
    instance: { args: ['--nounixsocket'], storageEngine: 'wiredTiger' },
  });
  await database.connect(mongo.getUri(), { autoIndex: false });
  createModels(database);
  methods = createMethods(database);
}, 60_000);

afterAll(async () => {
  await database.disconnect();
  await mongo?.stop();
});

const agentId = 'agent-event-stop';
const text = 'Partial automation response';
let installation = 0;
let capacitySlot = 0;

async function fixture(
  tenantId: string,
  target: 'project' | 'none' | 'existing' = 'project',
  legacy = false,
) {
  const _id = new database.Types.ObjectId();
  const user = { id: _id.toString(), tenantId };
  await database.models.User.create({
    _id,
    email: `${randomUUID()}@example.com`,
    role: 'USER',
  });
  const project = await methods.createChatProject(user.id, { name: 'Event project' });
  if (!project._id) throw new Error('Missing fixture project ID');
  const projectId = project._id.toString();
  const connection = await createConnections(database).bind({
    provider: 'github',
    installation: String(++installation),
    account: { id: '99', name: 'test' },
    createdBy: user.id,
  });
  if (!connection.ok) throw new Error('Could not bind test connection');
  const subscriptions = createSubscriptions(database);
  const subscription = await subscriptions.create(user.id, {
    agentId,
    connection: connection.value.id,
    events: ['github.check_suite.completed'],
    target: 'new',
    prompt: 'Read the result.',
    actors: 'write',
    bots: false,
    enabled: true,
    ...(target !== 'none' && { chatProjectId: projectId }),
  });
  const conversationId = randomUUID();
  const responseMessageId = randomUUID();
  const userMessage = {
    messageId: randomUUID(),
    conversationId,
    parentMessageId: String(Constants.NO_PARENT),
    text: 'Read the result.',
  };
  const req = {
    user,
    ...asTurn({ triggered: true }),
    body: {
      agent_id: agentId,
      conversationId,
      clientRequestId: randomUUID(),
      agentTrigger: {
        metadata: { revision: subscription.revision },
        event: {
          id: randomUUID(),
          type: 'github.check_suite.completed',
          occurredAt: Date.now(),
          source: { type: 'subscription', id: subscription.id },
        },
      },
    },
  } satisfies EventProjectRequest & Parameters<typeof createTriggerExecutionContext>[0];
  const request: EventProjectRequest & { user: typeof user } = req;
  if (target === 'existing') {
    const destination = await methods.createChatProject(user.id, { name: 'Moved project' });
    if (!destination._id) throw new Error('Missing fixture destination ID');
    await methods.saveConvo(
      { userId: user.id },
      {
        conversationId,
        chatProjectId: destination._id.toString(),
        codeEnvironmentMode: 'attached',
      },
      { appendMessageIds: [] },
    );
    request.resolvedConversation = await methods.getConvo(user.id, conversationId);
  }
  const verification: EventProjectDeps = {
    ...methods,
    getSubscription: subscriptions.get,
    loadOwner: async (identity) => {
      const owner = await methods.findUser({ _id: identity.ownerId });
      if (owner) owner.id = owner._id.toString();
      return owner;
    },
  };
  const identity = {
    subscriptionId: subscription.id,
    ownerId: user.id,
    tenantId,
    agentId,
    invocationMode: 'delegated',
  } as const;
  const owner = await verification.loadOwner(identity);
  if (!owner) throw new Error('Missing fixture owner');
  const refusal = await admitEventProject(request, owner, subscription, identity, verification);
  expect(refusal).toBeUndefined();
  expect(readChatTurnState(request).project != null).toBe(target !== 'existing');

  const trigger = createTriggerExecutionContext(req)?.source;
  if (trigger?.type !== 'trigger') throw new Error('Missing fixture trigger');
  const jobStore = new InMemoryJobStore({ ttlAfterComplete: 60_000 });
  const jobs = new GenerationJobManagerClass();
  jobs.configure({
    jobStore,
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
    cleanupOnComplete: false,
  });
  jobs.initialize();
  try {
    const job = await jobs.createJob(conversationId, user.id, conversationId, {
      initialMetadata: {
        trigger,
        endpoint: 'agents',
        agent_id: agentId,
        userMessage,
        responseMessageId,
        ...(!legacy &&
          getInitializedAgentJobMetadata(request, undefined, {
            conversationId,
            messageId: responseMessageId,
            codeEnvironmentMode: 'without_attached',
          })),
      },
    });
    await jobs.emitChunk(
      conversationId,
      {
        created: true,
        streamId: conversationId,
        message: {
          ...userMessage,
          sender: 'User',
          isCreatedByUser: true,
        },
      },
      { expectedCreatedAt: job.createdAt },
    );
    jobs.setContentParts(conversationId, [{ type: 'text', text }], job.createdAt);
    const deps: StopGenerationDeps = {
      jobs,
      messages: methods,
      getConvo: methods.getConvo,
      saveConvo: methods.saveConvo,
      runs: createTriggerRuns(mongoose),
      settleEvent: jest.fn(),
      restoreEventProject: (saved) => restoreEventProject(saved, verification),
      checkpoints: { capture: jest.fn(), remove: jest.fn() },
      schedules: {
        bindFixedScheduleStop: methods.bindFixedScheduleStop,
        beginFixedScheduleStop: methods.beginFixedScheduleStop,
        acknowledgeFixedScheduleStop: methods.acknowledgeFixedScheduleStop,
        beginScheduledStop: jest.fn(),
        acknowledgeScheduledStopPersistence: jest.fn(),
        recordScheduleOutcome: jest.fn(),
      },
    };
    return {
      user,
      _id,
      projectId,
      subscription,
      subscriptions,
      request,
      conversationId,
      responseMessageId,
      userMessage,
      conversation: () => methods.getConvo(user.id, conversationId),
      messages: () => methods.getMessages({ user: user.id, conversationId }),
      final: async () => JSON.parse((await jobStore.getJob(conversationId))?.finalEvent ?? 'null'),
      stop: () => stopGeneration({ streamId: conversationId, user, job }, deps),
      dispose: () => jobs.destroy(),
    };
  } catch (error) {
    await jobs.destroy();
    throw error;
  }
}

function inTenant<T>(test: (tenantId: string) => Promise<T>): Promise<T> {
  const tenantId = randomUUID();
  return tenantStorage.run({ tenantId }, () => test(tenantId));
}

it.each(['project', 'none'] as const)(
  'persists the first stopped turn with destination %s',
  (target) =>
    inTenant(async (tenantId) => {
      const env = await fixture(tenantId, target);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const original = Promise.resolve(
        ensureEventTurnConversation(
          {
            getConvo: methods.getConvo,
            saveConvo: async (...args) => {
              entered.resolve();
              await release.promise;
              return methods.saveConvo(...args);
            },
          },
          {
            req: env.request,
            conversationId: env.conversationId,
            endpoint: 'agents',
            context: 'original first write',
          },
        ),
      );
      try {
        await Promise.race([
          entered.promise,
          original.then(() => {
            throw new Error('Original save did not reach the barrier');
          }),
        ]);
        await expect(env.conversation()).resolves.toBeNull();
        await expect(env.stop()).resolves.toMatchObject({
          ok: true,
          value: { persistenceFailed: false },
        });
        const row = await env.conversation();
        expect(row?.chatProjectId ?? null).toBe(target === 'project' ? env.projectId : null);
        if (!row?.lastResponseAt) throw new Error('No durable reply stamp');
        expect(row).toMatchObject({
          codeEnvironmentMode: 'without_attached',
          lastResponseMessageId: env.responseMessageId,
        });
        const messages = await env.messages();
        expect(messages).toHaveLength(2);
        expect(messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              messageId: env.userMessage.messageId,
              isCreatedByUser: true,
            }),
            expect.objectContaining({
              messageId: env.responseMessageId,
              parentMessageId: env.userMessage.messageId,
              text,
              unfinished: true,
            }),
          ]),
        );
        expect(row.messages?.map(String).sort()).toEqual(
          messages.map((message) => String(message._id)).sort(),
        );
        expect(await env.final()).toMatchObject({
          final: true,
          aborted: true,
          conversation: {
            conversationId: env.conversationId,
            lastResponseAt: new Date(row.lastResponseAt).toISOString(),
            lastResponseMessageId: env.responseMessageId,
          },
        });
      } finally {
        release.resolve();
        await original.finally(env.dispose);
      }
    }),
);

it.each([
  'deleted project',
  'revoked access',
  'changed revision',
  'changed tenant',
  'missing owner',
  'legacy job',
])('refuses a first write for %s without leaving message rows', (reason) =>
  inTenant(async (tenantId) => {
    const env = await fixture(tenantId, 'project', reason === 'legacy job');
    try {
      if (reason === 'deleted project') await methods.deleteChatProject(env.user.id, env.projectId);
      if (reason === 'revoked access')
        await methods.updateAccessPermissions('USER', {
          [PermissionTypes.PROJECTS]: { [Permissions.USE]: false },
        });
      if (reason === 'changed revision') {
        expect(
          (
            await env.subscriptions.update(env.subscription.id, env.user.id, {
              prompt: 'Changed prompt.',
            })
          ).ok,
        ).toBe(true);
      }
      if (reason === 'changed tenant')
        await database.models.User.collection.updateOne(
          { _id: env._id },
          { $set: { tenantId: randomUUID() } },
        );
      if (reason === 'missing owner') await database.models.User.deleteOne({ _id: env._id });
      await expect(env.stop()).resolves.toMatchObject({
        ok: true,
        value: { persistenceFailed: true },
      });
      await expect(env.conversation()).resolves.toBeNull();
      await expect(env.messages()).resolves.toEqual([]);
      expect(await env.final()).toMatchObject({
        final: true,
        reconcile: true,
        reconcileReason: 'abort_persistence_failed',
      });
    } finally {
      await env.dispose();
    }
  }),
);

it('keeps the existing destination and workspace even after the subscription changes', () =>
  inTenant(async (tenantId) => {
    const env = await fixture(tenantId, 'existing');
    try {
      const before = await env.conversation();
      expect(before?.chatProjectId).toBeTruthy();
      expect(before?.chatProjectId).not.toBe(env.projectId);
      expect(
        (await env.subscriptions.update(env.subscription.id, env.user.id, { enabled: false })).ok,
      ).toBe(true);
      await expect(env.stop()).resolves.toMatchObject({
        ok: true,
        value: { persistenceFailed: false },
      });
      expect(await env.conversation()).toMatchObject({
        chatProjectId: before?.chatProjectId,
        codeEnvironmentMode: 'attached',
        lastResponseMessageId: env.responseMessageId,
      });
      expect(await env.messages()).toHaveLength(2);
    } finally {
      await env.dispose();
    }
  }));

async function restartMongo(): Promise<void> {
  /** On Windows the server is ended without a shutdown, which loses what is not on disk yet. */
  await database.connection.db!.admin().command({ fsync: 1 });
  await database.disconnect();
  await mongo.stop({ doCleanup: false });
  await mongo.start();
  await database.connect(mongo.getUri(), { autoIndex: false });
}

async function fixedFixture(tenantId: string) {
  const owner = new database.Types.ObjectId();
  const user = { id: owner.toString(), tenantId };
  const conversationId = randomUUID();
  const scheduleId = randomUUID();
  await methods.saveConvo(
    { userId: user.id },
    { conversationId, endpoint: 'agents', agent_id: agentId },
  );
  await methods.createSchedule({
    id: scheduleId,
    user: owner,
    agent_id: agentId,
    name: 'Fixed',
    prompt: 'Prompt',
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'UTC',
    target: 'fixed',
    targetConversationId: conversationId,
    enabled: true,
  });
  const scheduledFor = new Date(Date.now() - 1000);
  const ref = { scheduleId, scheduledFor, userId: user.id, tenantId, conversationId };
  const token = fixedOccurrenceToken(ref);
  const deliveryKey = randomUUID();
  const reservation = await methods.reserveStartedRun({
    scheduleId,
    scheduledFor,
    firedAt: scheduledFor,
    user: owner,
    conversationId,
    configRevision: 0,
    capacitySlot: capacitySlot++,
    deliveryKey,
    fixedScheduleTarget: conversationId,
  });
  if ('conflict' in reservation) throw new Error(`Reservation failed: ${reservation.conflict}`);
  if (!(await methods.admitFixedScheduleRun({ ...ref, deliveryKey, agentId, configRevision: 0 })))
    throw new Error('admission');
  const store = new InMemoryJobStore({ ttlAfterComplete: 0 });
  const jobs = GenerationJobManager;
  jobs.configure({
    jobStore: store,
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
    cleanupOnComplete: true,
    recordFixedDrain: createFixedDrainRecorder(methods.recordFixedScheduleDrain),
  });
  jobs.initialize();
  const service = createSchedulesService({
    methods: {
      ...methods,
      getRoleByName: async () => null,
      getFiles: async () => [],
      extendFilesTTL: async () => 0,
    },
    preflightMCP: async () => [],
    getAppConfig: async () => undefined,
    findUserById: async () => null,
    findBalance: async () => null,
    upsertBalance: async () => null,
    initializeNullBalance: async () => null,
    resolveAgentFireAccess: async () => 'ok',
    getChatProjectGrant: async () => null,
    isUserDeleting: async () => false,
    enqueueAgentTrigger: async () => undefined,
    getTriggerDelivery: async () => null,
  });
  const userMessage = {
    messageId: randomUUID(),
    conversationId,
    parentMessageId: String(Constants.NO_PARENT),
    text: 'Prompt',
  };
  const responseMessageId = randomUUID();
  const job = await jobs.createJob(conversationId, user.id, conversationId, {
    initialMetadata: {
      scheduleId,
      scheduledFor: scheduledFor.toISOString(),
      fixedScheduleToken: token,
      preserveForScheduleReconcile: true,
      endpoint: 'agents',
      userMessage,
      responseMessageId,
    },
  });
  const generation = { ...ref, createdAt: job.createdAt };
  if (!(await methods.bindFixedScheduleGeneration(generation))) throw new Error('binding');
  const provider = job.metadata!.providerExecutionId!;
  if (!(await jobs.beginProviderExecution(conversationId, job.createdAt, provider)))
    throw new Error('provider');
  await jobs.emitChunk(
    conversationId,
    {
      created: true,
      streamId: conversationId,
      message: { ...userMessage, sender: 'User', isCreatedByUser: true },
    },
    { expectedCreatedAt: job.createdAt },
  );
  jobs.setContentParts(conversationId, [{ type: 'text', text }], job.createdAt);
  const deps: StopGenerationDeps = {
    jobs,
    messages: methods,
    getConvo: methods.getConvo,
    saveConvo: methods.saveConvo,
    runs: { abort: jest.fn() },
    settleEvent: jest.fn(),
    restoreEventProject: jest.fn(),
    checkpoints: { capture: jest.fn(), remove: jest.fn() },
    schedules: service,
  };
  return {
    deps,
    ref,
    generation,
    store,
    jobs,
    provider,
    job,
    user,
    token,
    responseMessageId,
    stop: () => stopGeneration({ streamId: conversationId, user, job }, deps),
    hold: async () =>
      (
        await database.models.Conversation.findOne({ conversationId, user: user.id })
          .select('+fixedScheduleHold')
          .lean<Pick<IConversation, 'fixedScheduleHold'>>()
      )?.fixedScheduleHold,
    reconcile: () => service.engineDeps.reconcileFixedHolds!(new Date(), 100),
    service,
    row: async () =>
      database.models.ScheduleRun.findOne({ scheduleId })
        .select('+fixedDrainExecution +fixedPausedDrainExecution')
        .lean<IScheduleRun>(),
    receipt: async () =>
      (
        await database.models.ScheduleRun.findOne({ scheduleId })
          .select('+fixedDrainExecution')
          .lean<Pick<IScheduleRun, 'fixedDrainExecution'>>()
      )?.fixedDrainExecution,
    restart: async () => {
      await jobs.destroy({ settlementBudgetMs: 0 });
      jobs.configure({
        jobStore: new InMemoryJobStore(),
        eventTransport: new InMemoryEventTransport(),
      });
      jobs.initialize();
    },
    dispose: async () => {
      await jobs.markProviderExecutionDrained(conversationId, job.createdAt, provider);
      await jobs.destroy({ settlementBudgetMs: 0 });
    },
  };
}

it('persists the fixed Stop partial before releasing on a real exact provider drain', () =>
  inTenant(async (tenantId) => {
    const f = await fixedFixture(tenantId);
    try {
      await expect(f.stop()).resolves.toMatchObject({
        ok: true,
        value: { persistenceFailed: false },
      });
      const saved = await methods.getMessages({
        user: f.user.id,
        conversationId: f.ref.conversationId,
      });
      expect(saved).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            messageId: f.responseMessageId,
            unfinished: true,
            content: [{ type: 'text', text }],
          }),
        ]),
      );
      expect(await f.hold()).toBe(f.token);
      // A recovered drain flag is not the provider's exact receipt.
      await f.store.updateJob(f.ref.conversationId, { providerDrained: true }, f.job.createdAt);
      await f.reconcile();
      expect(await f.hold()).toBe(f.token);
      await f.jobs.markProviderExecutionDrained(f.ref.conversationId, f.job.createdAt, f.provider);
      await f.reconcile();
      expect(await f.hold()).toBeUndefined();
      expect(await f.store.getJob(f.ref.conversationId)).toBeNull();
    } finally {
      await f.dispose();
    }
  }));

it('recovers the acknowledged Stop after losing both job and provider receipt', () =>
  inTenant(async (tenantId) => {
    const f = await fixedFixture(tenantId);
    try {
      await expect(f.stop()).resolves.toMatchObject({ ok: true });
      await expect(
        f.jobs.markProviderExecutionDrained(f.ref.conversationId, f.job.createdAt, 'stale'),
      ).resolves.toBe(false);
      expect(await f.receipt()).toBeUndefined();
      await f.jobs.markProviderExecutionDrained(f.ref.conversationId, f.job.createdAt, f.provider);
      expect(await f.receipt()).toBe(f.provider);
      await f.restart();
      expect(await f.jobs.getJobStore().getJob(f.ref.conversationId)).toBeNull();
      expect(
        await f.jobs.hasProviderDrainReceipt(f.ref.conversationId, f.job.createdAt, f.provider),
      ).toBe(false);
      expect(await f.hold()).toBe(f.token);
      await f.reconcile();
      expect(await f.hold()).toBeUndefined();
    } finally {
      await f.dispose();
    }
  }));

it(
  'promotes the exact paused drain at expiry and recovers bookkeeping after Mongo restart',
  () =>
    inTenant(async (tenantId) => {
      const f = await fixedFixture(tenantId);
      const id = f.ref.conversationId;
      const outcome = {
        ...f.ref,
        streamId: id,
        jobCreatedAt: f.job.createdAt,
        status: 'interrupted' as const,
      };
      try {
        const action = buildPendingAction(buildToolApprovalPayload([]), {
          streamId: id,
          conversationId: id,
          runId: 'run',
          responseMessageId: f.responseMessageId,
        });
        await expect(f.jobs.approvals.pause(id, action)).resolves.toBe(true);
        await f.service.recordScheduleOutcome({ ...outcome, status: 'requires_action' });
        await expect(
          f.jobs.markProviderExecutionDrained(id, f.job.createdAt, 'wrong-provider'),
        ).resolves.toBe(false);
        expect((await f.row())?.fixedPausedDrainExecution).toBeUndefined();
        await expect(
          f.jobs.markProviderExecutionDrained(id, f.job.createdAt, f.provider),
        ).resolves.toBe(true);
        await restartMongo();
        expect(await f.row()).toMatchObject({
          status: 'requires_action',
          fixedPausedDrainExecution: f.provider,
        });
        expect(await f.receipt()).toBeUndefined();
        await f.reconcile();
        expect(await f.hold()).toBe(f.token);

        const expire: NonNullable<Parameters<typeof f.jobs.setApprovalExpiredHandler>[0]> = async (
          streamId,
          snapshot,
        ) => {
          await f.store.deleteJob(streamId, snapshot.createdAt);
          expect(await f.store.getJob(id)).toBeNull();
          const stale = {
            ...snapshot,
            providerExecutionId: 'stale',
            providerExecutionStartedId: 'stale',
          };
          await expect(
            recordExpiredScheduleApproval(streamId, stale, () => f.service),
          ).rejects.toThrow('Failed to settle expired scheduled approval');
          expect(await f.row()).toMatchObject({ status: 'requires_action' });
          await recordExpiredScheduleApproval(streamId, snapshot, () => f.service);
        };
        const winner = jest.fn(expire);
        f.jobs.setApprovalExpiredHandler(winner);
        // Interrupt after the actual run-row terminal write and before schedule bookkeeping.
        const write = jest.spyOn(database.models.Schedule, 'updateOne').mockImplementation(() => {
          throw new Error('bookkeeping unavailable');
        });
        try {
          await expect(f.jobs.expireApproval(id, action.actionId, f.job.createdAt)).resolves.toBe(
            true,
          );
          expect(winner).toHaveBeenCalledTimes(1);
          expect(await f.row()).toMatchObject({
            status: 'interrupted',
            bookkept: false,
            fixedDrainExecution: f.provider,
          });
        } finally {
          write.mockRestore();
        }
        await f.restart();
        await restartMongo();
        await f.reconcile();
        expect(await f.hold()).toBe(f.token);
        await methods.finalizeBookkeeping({ ...outcome, autoDisableAfterFailures: 3 });
        await f.reconcile();
        const [streamId, snapshot] = winner.mock.calls[0];
        await expect(
          recordExpiredScheduleApproval(streamId, snapshot, () => f.service),
        ).resolves.toBeUndefined();
        expect(await f.hold()).toBeUndefined();
      } finally {
        f.jobs.setApprovalExpiredHandler(undefined);
        await f.dispose();
      }
    }),
  60_000,
);

it.each([true, false])('keeps expiry held without proof (owner drains: %s)', (drains) =>
  inTenant(async (tenantId) => {
    const f = await fixedFixture(tenantId);
    const id = f.ref.conversationId;
    try {
      const action = buildPendingAction(buildToolApprovalPayload([]), {
        streamId: id,
        conversationId: id,
        runId: 'run',
        responseMessageId: f.responseMessageId,
      });
      await expect(f.jobs.approvals.pause(id, action)).resolves.toBe(true);
      await f.service.recordScheduleOutcome({ ...f.ref, status: 'requires_action' });
      f.jobs.setApprovalExpiredHandler((streamId, job) =>
        recordExpiredScheduleApproval(streamId, job, () => f.service),
      );
      await expect(f.jobs.expireApproval(id, action.actionId, f.job.createdAt)).resolves.toBe(true);
      expect(await f.receipt()).toBeUndefined();
      expect(await f.hold()).toBe(f.token);
      if (drains) {
        await expect(
          f.jobs.markProviderExecutionDrained(id, f.job.createdAt, f.provider),
        ).resolves.toBe(true);
        expect(await f.row()).toMatchObject({
          status: 'interrupted',
          bookkept: true,
          fixedDrainExecution: f.provider,
        });
      }
      await f.restart();
      await f.reconcile();
      expect(await f.hold()).toBe(drains ? undefined : f.token);
    } finally {
      f.jobs.setApprovalExpiredHandler(undefined);
      await f.dispose();
    }
  }),
);

it(
  'does not promote paused proof for Stop until the exact acknowledgment lands',
  () =>
    inTenant(async (tenantId) => {
      const f = await fixedFixture(tenantId);
      const id = f.ref.conversationId;
      try {
        const action = buildPendingAction(buildToolApprovalPayload([]), {
          streamId: id,
          conversationId: id,
          runId: 'run',
          responseMessageId: f.responseMessageId,
        });
        await expect(f.jobs.approvals.pause(id, action)).resolves.toBe(true);
        await f.jobs.markProviderExecutionDrained(id, f.job.createdAt, f.provider);
        // Keep the hold through Stop's eager cleanup so restart recovery must release it.
        const release = jest
          .spyOn(f.service.engineDeps.methods, 'releaseSettledScheduleHold')
          .mockResolvedValue(false);
        const ack = jest.spyOn(f.deps.schedules, 'acknowledgeFixedScheduleStop');
        ack.mockImplementationOnce(async (ref) => {
          await restartMongo();
          expect(
            await methods.acknowledgeFixedScheduleStop({ ...ref, attempt: randomUUID() }),
          ).toBe(false);
          const job = await f.service.engineDeps.getJobStatus(id);
          expect(job?.fixedTerminal?.providerExecutionId).toBe(f.provider);
          await methods.recordRunOutcome({
            ...f.ref,
            status: 'interrupted',
            fixedTerminal: job?.fixedTerminal,
            autoDisableAfterFailures: 3,
          });
          expect(await f.row()).toMatchObject({ status: 'started' });
          expect(await f.receipt()).toBeUndefined();
          await f.reconcile();
          expect(await f.hold()).toBe(f.token);
          return methods.acknowledgeFixedScheduleStop(ref);
        });
        await expect(f.stop()).resolves.toMatchObject({
          ok: true,
          value: { persistenceFailed: false },
        });
        release.mockRestore();
        expect(await f.receipt()).toBe(f.provider);
        expect(await f.hold()).toBe(f.token);
        await f.restart();
        await restartMongo();
        await f.reconcile();
        expect(await f.hold()).toBeUndefined();
      } finally {
        await f.dispose();
      }
    }),
  60_000,
);

it(
  'binds Stop to the resumed segment when resume wins the first abort CAS',
  () =>
    inTenant(async (tenantId) => {
      const f = await fixedFixture(tenantId);
      const id = f.ref.conversationId;
      const epoch = f.job.createdAt;
      const provider = randomUUID();
      try {
        const action = buildPendingAction(buildToolApprovalPayload([]), {
          streamId: id,
          conversationId: id,
          runId: 'run',
          responseMessageId: f.responseMessageId,
        });
        await expect(f.jobs.approvals.pause(id, action)).resolves.toBe(true);
        await expect(f.jobs.markProviderExecutionDrained(id, epoch, f.provider)).resolves.toBe(
          true,
        );
        expect((await f.row())?.fixedPausedDrainExecution).toBe(f.provider);
        expect(await f.receipt()).toBeUndefined();
        const transition = f.store.transitionStatusAndDrainSteers.bind(f.store);
        const abort = jest
          .spyOn(f.store, 'transitionStatusAndDrainSteers')
          .mockImplementationOnce(async (streamId, args) => {
            expect(args.expectProviderExecutionId).toBe(f.provider);
            await expect(
              f.jobs.approvals.resolve(
                id,
                action.actionId,
                { providerExecutionId: provider, providerDrained: true },
                epoch,
              ),
            ).resolves.toBe(true);
            await expect(f.jobs.beginProviderExecution(id, epoch, provider)).resolves.toBe(true);
            return transition(streamId, args);
          });
        const ack = jest.spyOn(f.deps.schedules, 'acknowledgeFixedScheduleStop');
        ack.mockImplementationOnce(async (ref) => {
          expect(ref.providerExecutionId).toBe(provider);
          await restartMongo();
          const stale = { ...ref, providerExecutionId: f.provider };
          expect(await methods.bindFixedScheduleStop(stale)).toBe(false);
          expect(await methods.acknowledgeFixedScheduleStop(stale)).toBe(false);
          expect((await f.row())?.fixedStopAcknowledged).toBeUndefined();
          expect(await f.hold()).toBe(f.token);
          return methods.acknowledgeFixedScheduleStop(ref);
        });
        await expect(f.stop()).resolves.toMatchObject({
          ok: true,
          value: { persistenceFailed: false },
        });
        expect(abort).toHaveBeenCalledTimes(2);
        expect(await f.row()).toMatchObject({
          fixedStopExecution: provider,
          fixedStopAcknowledged: (await f.row())?.fixedStopAttempt,
        });
        await expect(f.jobs.markProviderExecutionDrained(id, epoch, f.provider)).resolves.toBe(
          false,
        );
        await f.reconcile();
        expect(await f.receipt()).toBeUndefined();
        expect(await f.hold()).toBe(f.token);
        await expect(f.jobs.markProviderExecutionDrained(id, epoch, provider)).resolves.toBe(true);
        expect(await f.receipt()).toBe(provider);
        await f.restart();
        await f.reconcile();
        expect(await f.hold()).toBeUndefined();
      } finally {
        await f.dispose();
      }
    }),
  60_000,
);

it.each(['missing job', 'lost abort response'] as const)(
  'keeps the fixed hold after %s',
  (reason) =>
    inTenant(async (tenantId) => {
      const f = await fixedFixture(tenantId);
      try {
        if (reason === 'missing job') {
          await f.store.deleteJob(f.ref.conversationId, f.job.createdAt);
          await expect(f.stop()).resolves.toMatchObject({ ok: false });
        } else {
          f.deps.jobs = {
            getJob: f.jobs.getJob.bind(f.jobs),
            abortJob: async (...args) => {
              await f.jobs.abortJob(...args);
              throw new Error('abort result lost');
            },
          };
          await expect(f.stop()).rejects.toThrow('abort result lost');
        }
        const row = await database.models.ScheduleRun.findOne({
          scheduleId: f.ref.scheduleId,
        }).lean<Pick<IScheduleRun, 'fixedStopAcknowledged'>>();
        expect(row).toMatchObject({ abortSource: 'stop', fixedStopAttempt: expect.any(String) });
        expect(row?.fixedStopAcknowledged).toBeUndefined();
        expect(await f.hold()).toBe(f.token);
        await f.jobs.markProviderExecutionDrained(
          f.ref.conversationId,
          f.job.createdAt,
          f.provider,
        );
        if (reason === 'lost abort response') expect(await f.receipt()).toBe(f.provider);
        await f.restart();
        await f.reconcile();
        expect(await f.hold()).toBe(f.token);
      } finally {
        await f.dispose();
      }
    }),
);

it('does not call the fixed drain recorder for an ordinary paused generation', async () => {
  const jobs = new GenerationJobManagerClass();
  const recordFixedDrain = jest.fn(async () => {});
  jobs.configure({
    jobStore: new InMemoryJobStore(),
    eventTransport: new InMemoryEventTransport(),
    recordFixedDrain,
  });
  jobs.initialize();
  const id = randomUUID();
  try {
    const job = await jobs.createJob(id, randomUUID(), id);
    const provider = job.metadata!.providerExecutionId!;
    await expect(jobs.beginProviderExecution(id, job.createdAt, provider)).resolves.toBe(true);
    await expect(
      jobs.approvals.pause(
        id,
        buildPendingAction(buildToolApprovalPayload([]), {
          streamId: id,
          conversationId: id,
          runId: 'run',
          responseMessageId: randomUUID(),
        }),
      ),
    ).resolves.toBe(true);
    await expect(jobs.markProviderExecutionDrained(id, job.createdAt, provider)).resolves.toBe(
      true,
    );
    expect(recordFixedDrain).not.toHaveBeenCalled();
  } finally {
    await jobs.destroy({ settlementBudgetMs: 0 });
  }
});

it('does not allocate a persistence drain for a default turn', () => {
  expect(fixedOccurrenceWrites(undefined)).toBeUndefined();
});

it('waits for a detached write that adds another write before it settles', async () => {
  const writes = fixedOccurrenceWrites({ fixedScheduleToken: 'fixed' })!;
  const user = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  writes.track(user.promise.then(() => writes.track(response.promise)));
  const drained = jest.fn();
  const closing = writes.close().then(drained);
  user.resolve();
  await user.promise;
  expect(drained).not.toHaveBeenCalled();
  response.resolve();
  await closing;
  expect(drained).toHaveBeenCalledTimes(1);
});

it('keeps the hold on stale and unscoped acknowledgments after the provider drained', () =>
  inTenant(async (tenantId) => {
    const f = await fixedFixture(tenantId);
    try {
      const attempt = await methods.beginFixedScheduleStop(f.generation);
      expect(typeof attempt).toBe('string');
      await f.jobs.completeJob(f.ref.conversationId, undefined, f.job.createdAt);
      await f.jobs.markProviderExecutionDrained(f.ref.conversationId, f.job.createdAt, f.provider);
      await methods.recordRunOutcome({
        ...f.ref,
        status: 'interrupted',
        autoDisableAfterFailures: 3,
      });
      await methods.markRunAbortPersisted(f.ref.scheduleId, f.ref.scheduledFor);
      await expect(
        methods.acknowledgeFixedScheduleStop({
          ...f.generation,
          attempt: randomUUID(),
          providerExecutionId: f.provider,
        }),
      ).resolves.toBe(false);
      await expect(
        methods.acknowledgeFixedScheduleStop({
          ...f.generation,
          attempt: String(attempt),
          providerExecutionId: f.provider,
          createdAt: f.job.createdAt - 1,
        }),
      ).resolves.toBe(false);
      await expect(
        methods.acknowledgeFixedScheduleStop({
          ...f.generation,
          attempt: String(attempt),
          providerExecutionId: f.provider,
        }),
      ).resolves.toBe(false); // No winning abort bound this attempt.
      await f.reconcile();
      expect(await f.hold()).toBe(f.token);
    } finally {
      await f.dispose();
    }
  }));
