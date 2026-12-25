import { z } from 'zod';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { ToolNode } from '@librechat/agents';
import { AIMessage } from '@langchain/core/messages';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, tenantStorage } from '@librechat/data-schemas';
import { FileSources, PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import {
  Command,
  END,
  MemorySaver,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { AgentTriggerService } from '../triggers/service';
import { clearRedisTestPrefix, createRedisTestClient } from '~/stream/__tests__/helpers/redis';
import { readSessionStartTitle, SESSION_START_EVENT, SESSION_START_SOURCE } from './origin';
import { createSessionStart, createSessionStartAuthorization } from './start';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createStreamServices } from '~/stream/createStreamServices';
import { createAgentTriggerEnvelope } from '../triggers/envelope';
import { createAgentTriggerService } from '../triggers/service';
import { createAgentQueuedTurnLifecycle } from '../queuedTurns';
import { __resetShutdownStateForTests } from '~/app/shutdown';
import { SEND_MESSAGE, START_SESSION } from './contract';
import { buildHITLRunWiring } from '../hitl/runtime';
import { asTurn } from '~/agents/chat/turn.helper';
import { createSessionSend } from './send';

const approvalPayload = z.object({
  type: z.literal('tool_approval'),
  action_requests: z.array(
    z.object({
      name: z.string(),
      tool_call_id: z.string(),
      arguments: z.record(z.string(), z.unknown()),
      description: z.string().optional(),
    }),
  ),
  review_configs: z.array(
    z.object({
      action_name: z.string(),
      tool_call_id: z.string(),
      allowed_decisions: z.array(z.enum(['approve', 'reject'])),
    }),
  ),
});

const integration = process.env.REDIS_URI ? describe : describe.skip;
integration.each([
  ['with a tenant', 'session-a'],
  ['without tenants', undefined],
])('session messages across two Redis replicas, %s', (_label, tenantId) => {
  const db = createMethods(mongoose);
  const prefix = `session-send:${randomUUID()}:`;
  const clients = [createRedisTestClient(prefix), createRedisTestClient(prefix)];
  const [owner, ingress] = clients.map(() => new GenerationJobManagerClass());
  /** Stored records have no `tenantId` field at all on an install without tenants. */
  const owned = tenantId ? { tenantId } : {};
  const _id = new mongoose.Types.ObjectId();
  const user = { _id, id: String(_id), tenantId, role: 'USER' };
  const last = <T>(value: T[]): T | undefined => value[value.length - 1];
  const agentId = 'agent_session_send';
  const parent = (id: string) => `finished-${id}`;
  const within = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId, userId: user.id }, fn);
  let mongo: MongoMemoryServer;
  let service: AgentTriggerService;
  const appConfig: AppConfig = {
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
  };
  let startConfig = appConfig;
  const startDeps = {
    db,
    read: db.getSessionStartState,
    jobs: ingress,
    getConfig: async () => startConfig,
    enqueue: (...args: Parameters<AgentTriggerService['enqueue']>) => service.enqueue(...args),
  };
  const started: Array<{ id: string; title: string; text: string }> = [];
  const dispatched: {
    conversationId: string;
    text: string;
    parentMessageId: string;
    sessionRunBudget?: { id: string; ceiling: number };
  }[] = [];
  let queuedCeiling: number | undefined;
  let beforeQueuedDispatch: Promise<void> | undefined;
  const queue = createAgentQueuedTurnLifecycle({
    methods: db,
    getSessionRunBudget: async () => queuedCeiling,
    getGenerationJob: async (id) => (await ingress.getJob(id)) ?? null,
    getGenerationAdmissionEvidence: async () => null,
    enqueue: (input, options) => service.enqueue(input, options),
  });

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    createModels(mongoose);
    await Promise.all(clients.map((client) => client.connect()));
    [owner, ingress].forEach((manager, i) => {
      manager.configure(createStreamServices({ useRedis: true, redisClient: clients[i] }));
      manager.initialize();
    });
    service = createAgentTriggerService({
      methods: {
        ...db,
        getAgentTriggerDeliveryBatch: async ({ id, batchMemberIds }) =>
          db.getAgentTriggerDeliveryBatch({
            id,
            batchMemberIds: batchMemberIds?.map(
              (member) => new mongoose.Types.ObjectId(String(member)),
            ),
          }),
      },
      prepareContinue: async (...args) => {
        await beforeQueuedDispatch;
        return queue.prepareContinue(...args);
      },
      authorizeSource: createSessionStartAuthorization(startDeps),
      mintToken: () => 'fixture-token',
      deliveryOptions: { concurrency: 1, tickMs: 20 },
      fetch: async (_url, options) => {
        const body = JSON.parse(String(options?.body));
        const title = readSessionStartTitle({ ...asTurn({ triggered: true }), body });
        if (title) {
          const id = String(body.newConversationId);
          started.push({ id, title, text: body.text });
          return Response.json({
            status: 'started',
            streamId: id,
            conversationId: id,
            generationCreatedAt: Date.now(),
          });
        }
        const { conversationId, text, parentMessageId, sessionRunBudget } = body;
        dispatched.push({
          conversationId,
          text,
          parentMessageId,
          ...(sessionRunBudget && { sessionRunBudget }),
        });
        const job = await within(() => running(owner, conversationId));
        return Response.json({
          status: 'started',
          streamId: conversationId,
          conversationId,
          generationCreatedAt: job.createdAt,
        });
      },
    });
    await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
    const entry = await mongoose.models.Agent.collection.insertOne({
      id: agentId,
      ...owned,
      name: 'Session agent',
    });
    await Promise.all([
      mongoose.models.User.collection.insertOne({
        _id,
        ...owned,
        role: user.role,
        email: 'owner@example.test',
      }),
      mongoose.models.Role.collection.insertOne({
        name: user.role,
        ...owned,
        permissions: { AGENTS: { USE: true } },
      }),
      mongoose.models.AclEntry.collection.insertOne({
        ...owned,
        principalId: _id,
        principalType: PrincipalType.USER,
        resourceId: entry.insertedId,
        resourceType: ResourceType.AGENT,
        permBits: PermissionBits.VIEW,
      }),
    ]);
  }, 60_000);

  afterAll(async () => {
    await service?.stop();
    __resetShutdownStateForTests();
    await Promise.all([owner.destroy(), ingress.destroy()]);
    await clearRedisTestPrefix(clients[0], prefix);
    clients.forEach((client) => client.disconnect());
    await mongoose.disconnect();
    await mongo?.stop();
  });

  async function chat(
    fields: { tenantId?: string; user?: string; title?: string; sessionStarted?: boolean } = {},
  ) {
    const conversationId = randomUUID();
    await mongoose.models.Conversation.collection.insertOne({
      conversationId,
      user: user.id,
      ...owned,
      endpoint: 'agents',
      agent_id: agentId,
      title: 'Project notes',
      isTemporary: false,
      lastResponseMessageId: parent(conversationId),
      ...fields,
    });
    await mongoose.models.Message.collection.insertOne({
      conversationId,
      user: user.id,
      ...owned,
      messageId: parent(conversationId),
      isCreatedByUser: false,
      createdAt: new Date(),
      text: 'Original answer',
    });
    return conversationId;
  }

  async function running(manager: GenerationJobManagerClass, id: string, protectedRun = true) {
    const job = await manager.createJob(id, user.id, id, {
      initialMetadata: {
        agent_id: agentId,
        endpoint: 'agents',
        generationProtocolVersion: 2,
        sessionMessageCapable: true,
      },
    });
    if (protectedRun) {
      await manager.updateMetadata(
        id,
        {
          sessionBudgetExecutionId: job.metadata?.providerExecutionId,
        },
        job.createdAt,
      );
    }
    return job;
  }

  async function proposal(
    target: string,
    sourceId = randomUUID(),
    sourceCreatedAt?: number,
    title = 'Project notes',
    ceiling?: number,
  ) {
    const createdAt = sourceCreatedAt ?? (await running(ingress, sourceId)).createdAt;
    const appConfig: AppConfig = {
      config: {},
      endpoints: { agents: { sessionSend: true, sessionRunBudget: ceiling } },
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
    };
    let currentConfig = appConfig;
    const send = createSessionSend(
      {
        user: mongoose.model<IUser>('User').hydrate(user),
        body: {},
        authStrategy: 'jwt',
        config: appConfig,
      },
      { agentId, conversationId: sourceId, selected: true, triggered: false, createdAt },
      {
        db,
        jobs: ingress,
        getConfig: async () => currentConfig,
        queue: { methods: db, lifecycle: queue },
      },
    );
    if (!send) throw new Error('Missing session tool');
    const saver = new MemorySaver();
    const config = { configurable: { thread_id: randomUUID(), run_id: 'session-test' } };
    const call = 'send-call';
    const text = 'Use the exact text.\nSecond line.';
    const graph = (approval?: Parameters<typeof send.forRun>[0]) => {
      const { hook, tool } = send.forRun(approval);
      const wiring = buildHITLRunWiring(
        { enabled: true, mode: 'bypass', ask: [SEND_MESSAGE] },
        {},
        [],
        [],
        undefined,
        hook,
      );
      if (!wiring) throw new Error('Missing approval wiring');
      return new StateGraph(MessagesAnnotation)
        .addNode(
          'tools',
          new ToolNode<typeof MessagesAnnotation.State>({
            tools: [tool],
            executingAgentId: agentId,
            hookRegistry: wiring.hooks,
            humanInTheLoop: wiring.humanInTheLoop,
          }),
        )
        .addEdge(START, 'tools')
        .addEdge('tools', END)
        .compile({ checkpointer: saver });
    };
    const built = graph();
    const result = await built.invoke(
      {
        messages: [
          new AIMessage({
            content: '',
            tool_calls: [
              {
                id: call,
                name: SEND_MESSAGE,
                args: { conversation_id: target, text },
              },
            ],
          }),
        ],
      },
      config,
    );
    const interrupt = (await built.getState(config)).tasks[0]?.interrupts[0];
    return {
      interrupt,
      disableTools() {
        currentConfig = { ...appConfig, endpoints: { agents: { capabilities: [] } } };
      },
      result,
      text,
      async approve() {
        if (!interrupt?.id) throw new Error('Expected an approval');
        const payload = approvalPayload.parse(interrupt.value);
        expect(payload.action_requests[0]).toMatchObject({
          arguments: { title, text },
        });
        expect(payload.action_requests[0].description).toContain(JSON.stringify(text));
        expect(payload.review_configs[0].allowed_decisions).toEqual(['approve', 'reject']);
        return graph({ payload, decisions: [{ tool_call_id: call, decision: 'approve' }] }).invoke(
          new Command({ resume: { [interrupt.id]: { [call]: { type: 'approve' } } } }),
          {
            configurable: {
              ...config.configurable,
              __librechat_tool_approval_review: { interruptId: interrupt.id, payload },
            },
          },
        );
      },
    };
  }

  it('steers a live job from the other replica only after approval and blocks chains', () =>
    within(async () => {
      const id = await chat();
      const target = await running(owner, id);
      const request = await proposal(id);
      expect(await owner.steering.peek(id, target.createdAt)).toEqual([]);
      const result = await request.approve();
      expect(last(result.messages)?.content).toBe('accepted as a steer');
      expect(await owner.steering.peek(id, target.createdAt)).toMatchObject([
        { text: request.text },
      ]);
      expect(await owner.getJobStore().getJob(id)).toMatchObject({ sessionMessage: true });
      const chain = await proposal(await chat(), id, target.createdAt);
      expect(chain.interrupt).toBeUndefined();
      expect(last(chain.result.messages)?.content).toContain('not delivered:');
    }));

  it('refuses a live legacy run without falling back to a queued turn', () =>
    within(async () => {
      const id = await chat();
      const target = await running(owner, id, false);
      const request = await proposal(id);
      expect(request.interrupt).toBeUndefined();
      expect(last(request.result.messages)?.content).toContain('not delivered:');
      expect(await owner.steering.peek(id, target.createdAt)).toEqual([]);
      expect(dispatched.some((turn) => turn.conversationId === id)).toBe(false);
    }));

  it('queues an idle target and wakes it through the existing trigger worker', () =>
    within(async () => {
      const id = await chat();
      const request = await proposal(id);
      const result = await request.approve();
      expect(last(result.messages)?.content).toBe('queued as the next turn');
      const deadline = Date.now() + 5_000;
      while (!dispatched.some((turn) => turn.conversationId === id) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(dispatched).toContainEqual({
        conversationId: id,
        text: request.text,
        parentMessageId: parent(id),
      });
    }));

  it('carries the approved idle recipient ceiling through durable dispatch', () =>
    within(async () => {
      const id = await chat();
      const request = await proposal(id, undefined, undefined, undefined, 30_000);
      expect(last((await request.approve()).messages)?.content).toBe('queued as the next turn');
      const deadline = Date.now() + 5_000;
      while (!dispatched.some((turn) => turn.conversationId === id) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(dispatched.find((turn) => turn.conversationId === id)?.sessionRunBudget).toEqual({
        id: expect.any(String),
        ceiling: 30_000,
      });
    }));

  it('does not dispatch a queued session recipient after the operator lowers its ceiling', () =>
    within(async () => {
      const id = await chat();
      const gate = Promise.withResolvers<void>();
      beforeQueuedDispatch = gate.promise;
      queuedCeiling = 40_000;
      try {
        const request = await proposal(id, undefined, undefined, undefined, 40_000);
        expect(last((await request.approve()).messages)?.content).toBe('queued as the next turn');
        const filter = { conversationId: id };
        expect(await mongoose.models.AgentQueuedTurn.findOne(filter).lean()).toMatchObject({
          sessionTarget: { ceiling: 40_000 },
        });
        queuedCeiling = 30_000;
        gate.resolve();

        const deadline = Date.now() + 5_000;
        let row = await mongoose.models.AgentQueuedTurn.findOne(filter).lean();
        while (row?.status !== 'dead' && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          row = await mongoose.models.AgentQueuedTurn.findOne(filter).lean();
        }
        expect(row).toMatchObject({
          status: 'dead',
          sessionTarget: { ceiling: 40_000 },
          terminalReceipt: { failure: { code: 'SESSION_RUN_BUDGET_UNAVAILABLE' } },
        });
        expect(dispatched.some((turn) => turn.conversationId === id)).toBe(false);
      } finally {
        gate.resolve();
        beforeQueuedDispatch = undefined;
        queuedCeiling = undefined;
      }
    }));

  it('refuses foreign owners and tenants without opening review', () =>
    within(async () => {
      for (const fields of [
        { user: String(new mongoose.Types.ObjectId()) },
        { tenantId: 'session-b' },
      ]) {
        const request = await proposal(await chat(fields));
        expect(request.interrupt).toBeUndefined();
        expect(last(request.result.messages)?.content).toContain('not delivered:');
      }
    }));

  it('binds approval to the entire persisted title, not a clipped preview', () =>
    within(async () => {
      const title = `${'a'.repeat(220)} reviewed suffix`;
      const id = await chat({ title });
      const request = await proposal(id, undefined, undefined, title);
      await mongoose.models.Conversation.collection.updateOne(
        { conversationId: id },
        { $set: { title: `${title} changed` } },
      );
      expect(last((await request.approve()).messages)?.content).toContain('not delivered:');
      expect(await mongoose.models.AgentQueuedTurn.countDocuments({ conversationId: id })).toBe(0);
    }));

  it('rechecks the tools capability before delivering an already reviewed message', () =>
    within(async () => {
      const id = await chat();
      const request = await proposal(id);
      request.disableTools();
      expect(last((await request.approve()).messages)?.content).toContain('not delivered:');
      expect(await mongoose.models.AgentQueuedTurn.countDocuments({ conversationId: id })).toBe(0);
    }));

  it('refuses a stale idle approval when a new generation starts', () =>
    within(async () => {
      const id = await chat();
      const request = await proposal(id);
      const job = await running(owner, id);
      expect(last((await request.approve()).messages)?.content).toContain('not delivered:');
      expect(await mongoose.models.AgentQueuedTurn.countDocuments({ conversationId: id })).toBe(0);
      expect(await owner.steering.peek(id, job.createdAt)).toEqual([]);
    }));
  it.each([
    [undefined, 30_000, false],
    [40_000, 30_000, false],
    [30_000, 30_000, true],
    [20_000, 30_000, true],
    [20_000, undefined, true],
    [0, undefined, false],
  ])('checks a pinned start ceiling of %s against current policy %s', (pinned, current, allowed) =>
    within(async () => {
      const id = randomUUID();
      const envelope = createAgentTriggerEnvelope({
        mode: 'fire',
        requestId: id,
        deliveryId: id,
        receivedAt: Date.now(),
        principal: { id: user.id, tenantId },
        event: {
          id,
          type: SESSION_START_EVENT,
          occurredAt: Date.now(),
          source: { type: 'internal', id: SESSION_START_SOURCE },
        },
        target: { agentId },
        input: 'Approved first message',
        run: {
          conversationId: id,
          metadata: {
            title: 'Approved chat',
            agent_name: 'Session agent',
            ...(pinned != null && { sessionCeiling: pinned }),
          },
        },
      });
      startConfig = { ...appConfig, endpoints: { agents: { sessionRunBudget: current } } };
      try {
        if (allowed) {
          await expect(
            createSessionStartAuthorization(startDeps)(envelope),
          ).resolves.toBeUndefined();
        } else {
          await expect(service.dispatch(envelope)).rejects.toMatchObject({
            code: 'SESSION_START_STALE',
            retryable: false,
          });
          expect(started.some((entry) => entry.id === id)).toBe(false);
        }
      } finally {
        startConfig = appConfig;
      }
    }),
  );

  it('refuses an approved start when the worker reloads an explicit tool deny', () =>
    within(async () => {
      const id = randomUUID();
      const envelope = createAgentTriggerEnvelope({
        mode: 'fire',
        requestId: id,
        deliveryId: id,
        receivedAt: Date.now(),
        principal: { id: user.id, tenantId },
        event: {
          id,
          type: SESSION_START_EVENT,
          occurredAt: Date.now(),
          source: { type: 'internal', id: SESSION_START_SOURCE },
        },
        target: { agentId },
        input: 'Approved first message',
        run: {
          conversationId: id,
          metadata: { title: 'Approved chat', agent_name: 'Session agent' },
        },
      });
      let current = appConfig;
      const authorize = createSessionStartAuthorization({
        ...startDeps,
        getConfig: async () => current,
      });
      await expect(authorize(envelope)).resolves.toBeUndefined();
      current = {
        ...appConfig,
        endpoints: { agents: { toolApproval: { enabled: true, deny: ['start_*'] } } },
      };
      await expect(authorize(envelope)).rejects.toMatchObject({
        code: 'SESSION_START_STALE',
        retryable: false,
      });
    }));

  it('withholds start_session on an already-started chat after an authorization cache hit', () =>
    within(async () => {
      const conversationId = await chat({ sessionStarted: true });
      // A cache hit establishes access without populating resolvedConversation.
      const req = {
        user: mongoose.model<IUser>('User').hydrate(user),
        body: { conversationId },
        authStrategy: 'jwt',
        config: appConfig,
      };
      const scope = { agentId, conversationId, createdAt: 1, selected: true, triggered: false };
      await expect(createSessionStart(req, scope, startDeps)).resolves.toBeUndefined();
      const read = jest.fn().mockRejectedValueOnce(new Error('unavailable'));
      await expect(createSessionStart(req, scope, { ...startDeps, read })).resolves.toBeUndefined();
    }));

  it('starts a new session only after one-time review of the title, agent and first message', () =>
    within(async () => {
      const source = await chat();
      const job = await running(ingress, source);
      const req = {
        user: mongoose.model<IUser>('User').hydrate(user),
        body: {},
        authStrategy: 'jwt',
        config: appConfig,
      };
      const scope = {
        agentId,
        conversationId: source,
        createdAt: job.createdAt,
        selected: true,
        triggered: false,
      };
      const start = await createSessionStart(req, scope, startDeps);
      if (!start) throw new Error('Expected start_session');
      const saver = new MemorySaver();
      const config = { configurable: { thread_id: randomUUID(), run_id: 'start-test' } };
      const input = { agent_id: agentId, title: 'New project', text: 'First message, exactly.' };
      const graph = (evidence?: Parameters<typeof start.forRun>[0]) => {
        const { hook, tool } = start.forRun(evidence);
        const wiring = buildHITLRunWiring(
          { enabled: true, mode: 'bypass', ask: [START_SESSION] },
          {},
          [],
          [],
          undefined,
          hook,
        );
        if (!wiring) throw new Error('Expected approval wiring');
        return new StateGraph(MessagesAnnotation)
          .addNode(
            'tools',
            new ToolNode<typeof MessagesAnnotation.State>({
              tools: [tool],
              executingAgentId: agentId,
              hookRegistry: wiring.hooks,
              humanInTheLoop: wiring.humanInTheLoop,
            }),
          )
          .addEdge(START, 'tools')
          .addEdge('tools', END)
          .compile({ checkpointer: saver });
      };
      const proposed = graph();
      await proposed.invoke(
        {
          messages: [
            new AIMessage({
              content: '',
              tool_calls: [{ id: 'start-call', name: START_SESSION, args: input }],
            }),
          ],
        },
        config,
      );
      const paused = (await proposed.getState(config)).tasks[0]?.interrupts[0];
      if (!paused?.id) throw new Error('Expected owner approval');
      const payload = approvalPayload.parse(paused.value);
      expect(payload.action_requests[0].arguments).toMatchObject({
        ...input,
        agent_name: 'Session agent',
      });
      expect(payload.action_requests[0].description).toContain('New project');
      expect(started).toEqual([]);
      const result = await graph({
        payload,
        decisions: [{ tool_call_id: 'start-call', decision: 'approve' }],
      }).invoke(new Command({ resume: { [paused.id]: { 'start-call': { type: 'approve' } } } }), {
        configurable: {
          ...config.configurable,
          __librechat_tool_approval_review: { interruptId: paused.id, payload },
        },
      });
      const content = last(result.messages)?.content;
      expect(content).toEqual(expect.stringMatching(/^queued new session: /));
      const deadline = Date.now() + 5_000;
      while (started.length === 0 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(started).toEqual([
        {
          id: String(content).slice('queued new session: '.length),
          title: input.title,
          text: input.text,
        },
      ]);
      await expect(
        createSessionStart(req, { ...scope, triggered: true }, startDeps),
      ).resolves.toBeUndefined();
    }));
});
