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
} from '@librechat/data-schemas';
import type { EventProjectDeps, EventProjectRequest } from './events/project';
import type { StopGenerationDeps } from './stop';
import {
  admitEventProject,
  getInitializedAgentJobMetadata,
  restoreEventProject,
} from './events/project';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createTriggerExecutionContext } from './authority/context';
import { ensureEventTurnConversation } from '~/conversations/save';
import { stopGeneration } from './stop';

const database = new mongoose.Mongoose();
let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await database.connect(mongo.getUri());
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
    _isAgentTrigger: true,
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
  expect(request._eventChatProject != null).toBe(target !== 'existing');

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
      restoreEventProject: (saved) => restoreEventProject(saved, verification),
      checkpoints: { capture: jest.fn(), remove: jest.fn() },
      schedules: {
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
