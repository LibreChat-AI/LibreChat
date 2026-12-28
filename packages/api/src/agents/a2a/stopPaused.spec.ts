import { TaskState } from '@a2a-js/sdk';
import { EventEmitter } from 'node:events';
import { MemorySaver } from '@langchain/langgraph';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { createServer, request as httpRequest } from 'node:http';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { agentsEndpointSchema, a2aRuntimeSchema } from 'librechat-data-provider';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig, StoredResponseRecord } from '@librechat/data-schemas';
import type { ChatResult } from '@langchain/core/outputs';
import type { AddressInfo, Socket } from 'node:net';
import type { GenerationJob } from '~/types/stream';
import type { A2AServer } from './server.helper';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { recordExpiredScheduleApproval } from '~/schedules/service';
import { createResponseRetirement } from '../responses/retirement';
import { ApprovalLifecycle } from '~/stream/ApprovalLifecycle';
import { captureRunPendingAction } from '../hitl/capture';
import { toClientPendingAction } from '../hitl/policy';
import { isReviewInterrupt } from '../hitl/interrupt';
import { REVIEW_EXPIRED } from '../responses/expiry';
import { startA2AServer } from './server.helper';
import { cancelPausedA2ATasks } from './run';
import { resolveA2AChild } from './child';
import { stopGeneration } from '../stop';
import { createRun } from '../run';

const checkpointer = new MemorySaver();
jest.mock('../checkpointer', () => ({
  ...jest.requireActual('../checkpointer'),
  getAgentCheckpointer: jest.fn(async () => checkpointer),
}));

const servers: A2AServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const serveAsking = async (): Promise<A2AServer> => {
  const server = await startA2AServer((script) => {
    if (script.said === 'Lisbon') {
      script.artifact('Booked.');
      return script.status(TaskState.TASK_STATE_COMPLETED);
    }
    script.artifact('Checking. ');
    script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which city?');
  });
  servers.push(server);
  return server;
};

const configFor = (card: string, address: string, extra: object = {}): AppConfig =>
  ({
    endpoints: {
      agents: agentsEndpointSchema.parse({
        checkpointer: { type: 'memory' },
        sdkRuntimes: {
          travel: {
            roles: ['USER'],
            a2a: a2aRuntimeSchema.parse({ card, allowedAddresses: [address], ...extra }),
          },
        },
      }),
    },
  }) as unknown as AppConfig;

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((done) => setTimeout(done, 15));
  expect(check()).toBe(true);
};

const primaryAgent = {
  id: 'agent_travel',
  provider: 'openAI',
  model_parameters: { model: 'gpt-4o-mini' },
  tools: ['ask_user_question'],
  toolDefinitions: [
    { name: 'ask_user_question', description: 'Ask', parameters: { type: 'object' } },
  ],
  sdk_runtime: { id: 'travel', protocolVersion: 1 },
} as never;

class ParentModel extends BaseChatModel {
  private called = false;
  _llmType() {
    return 'fake-parent';
  }

  bindTools() {
    return this;
  }

  async _generate(): Promise<ChatResult> {
    throw new Error('unused');
  }

  async *_streamResponseChunks() {
    const message = this.called
      ? new AIMessageChunk({ content: 'Done.' })
      : new AIMessageChunk({
          content: '',
          tool_call_chunks: [
            {
              type: 'tool_call_chunk',
              index: 0,
              id: 'call_sub',
              name: 'subagent',
              args: JSON.stringify({ subagent_type: 'agent_travel', description: 'Book a trip' }),
            },
          ],
        });
    this.called = true;
    yield new ChatGenerationChunk({ text: '', message });
  }
}

async function pauseRun(appConfig: AppConfig, id: string, asSubagent = false) {
  const child = {
    id: 'agent_travel',
    name: 'Travel',
    description: 'Books trips',
    provider: 'openAI',
    model: 'gpt-4o-mini',
    sdk_runtime: { id: 'travel', protocolVersion: 1 as const },
  };
  const agent = asSubagent
    ? ({
        id: 'agent_parent',
        name: 'Parent',
        provider: 'openAI',
        model: 'gpt-4o-mini',
        model_parameters: { model: 'gpt-4o-mini' },
        tools: [],
        subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_travel'] },
        lazySubagentConfigs: [
          {
            ...child,
            configId: 'travel',
            a2a: resolveA2AChild(child, appConfig, 'USER'),
            resolve: async () => ({ ...child, tools: [] }),
          },
        ],
      } as never)
    : primaryAgent;
  const run = await createRun({
    agents: [agent],
    appConfig,
    conversationId: id,
    signal: new AbortController().signal,
    user: { id: 'user-1', role: 'USER' } as never,
    runId: `run-${id}`,
    hitlCapable: true,
    ...(asSubagent ? {} : { a2aTurn: { text: 'Book a trip' } }),
  });
  if (asSubagent) run.Graph!.overrideModel = new ParentModel({});
  await run.processStream(
    { messages: [new HumanMessage('Book a trip')] },
    { version: 'v2', configurable: { thread_id: id } },
  );
  const interrupt = run.getInterrupt();
  if (!isReviewInterrupt(interrupt)) throw new Error('Expected a pause for review');
  return captureRunPendingAction({
    run,
    payload: interrupt.payload,
    agents: [],
    resumeAgentIds: asSubagent ? ['agent_parent', 'agent_travel'] : ['agent_travel'],
    aliases: [],
    context: {
      streamId: id,
      conversationId: id,
      runId: `run-${id}`,
      responseMessageId: `resp-${id}`,
      interruptId: interrupt.interruptId,
      threadId: id,
      ttlMs: 60_000,
    },
  });
}

const stopPaused = (
  id: string,
  appConfig: AppConfig,
  pendingAction: ReturnType<typeof captureRunPendingAction>,
  extraMeta: Record<string, unknown> = {},
  status: 'requires_action' | 'running' = 'requires_action',
) => {
  const metadata =
    status === 'running'
      ? {
          userId: 'user-1',
          conversationId: id,
          a2aPausedTasks: pendingAction.a2aPausedTasks,
          ...extraMeta,
        }
      : { userId: 'user-1', conversationId: id, pendingAction, ...extraMeta };
  const job: GenerationJob = {
    streamId: id,
    status,
    createdAt: 1000,
    abortController: new AbortController(),
    readyPromise: Promise.resolve(),
    resolveReady: () => undefined,
    emitter: new EventEmitter(),
    metadata,
  };
  const noop = async () => undefined;
  const ok = async () => true;
  return stopGeneration(
    { streamId: id, job, user: { id: 'user-1' }, agents: appConfig.endpoints?.agents },
    {
      jobs: {
        getJob: async () => null,
        abortJob: async () => ({
          success: true,
          jobData: { streamId: id, createdAt: 1000, status: 'aborted', ...metadata },
          content: [],
        }),
      },
      messages: {
        saveMessage: async (_c: unknown, m: object) => ({ ...m, _id: 'msg-1' }),
        getMessages: async () => [],
        getPersistedPrivateTextId: async () => null,
        getPrivateMessageTexts: async () => new Map(),
      },
      getConvo: async () => ({ conversationId: id }),
      saveConvo: async () => ({ conversationId: id }),
      restoreEventProject: () => undefined,
      checkpoints: { capture: noop, remove: noop },
      schedules: {
        beginScheduledStop: async () => false,
        acknowledgeScheduledStopPersistence: ok,
        recordScheduleOutcome: ok,
        beginFixedScheduleStop: noop,
        bindFixedScheduleStop: ok,
        acknowledgeFixedScheduleStop: ok,
      },
      runs: { abort: noop },
      settleEvent: ok,
      cancelPausedA2A: cancelPausedA2ATasks,
    } as unknown as Parameters<typeof stopGeneration>[1],
  );
};

const retireBackground = (
  id: string,
  appConfig: AppConfig,
  pendingAction: ReturnType<typeof captureRunPendingAction>,
  mode: 'cancel' | 'expire',
) => {
  const record: StoredResponseRecord = {
    userId: 'user-1',
    tenantId: 'default',
    responseId: id,
    agentId: 'agent_travel',
    conversationId: id,
    sourceKeyId: 'key-1',
    requestKey: `req-${id}`,
    requestJSON: '{}',
    fingerprint: '',
    parentMessageId: 'msg-0',
    status: 'requires_action',
    revision: 1,
    createdAt: new Date(1000),
    updatedAt: new Date(1000),
    generationCreatedAt: 1000,
    review: {
      actionId: pendingAction.actionId,
      providerExecutionId: 'exec-1',
      expiresAt: 2000,
      partialResponseJSON: JSON.stringify({ id, output: [] }),
      pendingActionJSON: JSON.stringify(pendingAction),
    },
  };
  const ended: StoredResponseRecord = {
    ...record,
    status: mode === 'cancel' ? 'cancelled' : 'failed',
  };
  const retire = createResponseRetirement({
    storage: {
      readCleanupIdentity: async () => null,
      requestCancellation: async () => ({ ...record, cancellationRequestedAt: new Date(3000) }),
      read: async () => (mode === 'cancel' ? ended : record),
      stageTerminal: async () => ({ ok: true, record: ended }),
      finishTerminal: async () => ({ ok: true, record: ended }),
    } as never,
    jobs: {
      getJob: async () => null,
      abortJob: async () => ({ success: true }),
      finishProviderTerminalPersistence: async () => undefined,
    } as never,
    now: () => 5000,
    recoverTerminal: async (rec) => rec as never,
    cancelPausedA2A: (tasks) => cancelPausedA2ATasks(tasks, appConfig),
  });
  return mode === 'cancel'
    ? retire({ userId: 'user-1', tenantId: 'default' }, id)
    : retire({ userId: 'user-1', tenantId: 'default' }, id, undefined, {
        record,
        error: REVIEW_EXPIRED,
      });
};

describe('canceling paused remote A2A tasks on stop and expiry', () => {
  it.each(['chat', 'subagent', 'automation', 'resuming', 'background'] as const)(
    'cancels the paused remote task once on Stop (%s) and keeps task ids off the client action',
    async (surface) => {
      const server = await serveAsking();
      const appConfig = configFor(server.card, server.address);
      const id = `stop-${surface}`;
      const pendingAction = await pauseRun(appConfig, id, surface === 'subagent');
      expect(toClientPendingAction(pendingAction)).not.toHaveProperty('a2aPausedTasks');

      if (surface === 'background') {
        expect(await retireBackground(id, appConfig, pendingAction, 'cancel')).toBe('stopped');
      } else if (surface === 'resuming') {
        const store = new InMemoryJobStore();
        await store.createJob(id, 'user-1', id);
        const lifecycle = new ApprovalLifecycle(store, {});
        await lifecycle.pause(id, pendingAction);
        await lifecycle.resolve(id, pendingAction.actionId);
        const resumedJob = await store.getJob(id);
        expect(resumedJob?.a2aPausedTasks).toEqual(pendingAction.a2aPausedTasks);
        expect((await stopPaused(id, appConfig, pendingAction, {}, 'running')).ok).toBe(true);
      } else {
        const extra =
          surface === 'automation'
            ? { scheduleId: 'sched-1', scheduledFor: '2026-12-25T18:00:00.000Z' }
            : {};
        expect((await stopPaused(id, appConfig, pendingAction, extra)).ok).toBe(true);
      }

      await until(() => server.canceled.length === 1);
      expect(server.canceled).toHaveLength(1);
    },
  );

  it.each(['chat-or-automation', 'background'] as const)(
    'cancels the paused remote task on expiry (%s)',
    async (surface) => {
      const server = await serveAsking();
      const appConfig = configFor(server.card, server.address);
      const id = `exp-${surface}`;
      const pendingAction = await pauseRun(appConfig, id);

      if (surface === 'background') {
        expect(await retireBackground(id, appConfig, pendingAction, 'expire')).toBe('stopped');
      } else {
        const store = new InMemoryJobStore();
        await store.createJob(id, 'user-1', id);
        const lifecycle = new ApprovalLifecycle(store, {});
        await lifecycle.pause(id, pendingAction);
        const expired = await lifecycle.expireWithIdentity(id, pendingAction.actionId);
        await recordExpiredScheduleApproval(id, expired!, () => ({
          recordScheduleOutcome: async () => true,
          recordFixedApprovalExpiry: async () => true,
          cancelPausedA2A: (tasks) => cancelPausedA2ATasks(tasks, appConfig),
        }));
      }

      await until(() => server.canceled.length === 1);
      expect(server.canceled).toHaveLength(1);
    },
  );

  it('sends no cancel when a paused question is answered', async () => {
    const server = await serveAsking();
    const appConfig = configFor(server.card, server.address);
    const id = 'answered-1';
    const pendingAction = await pauseRun(appConfig, id);

    const store = new InMemoryJobStore();
    await store.createJob(id, 'user-1', id);
    const lifecycle = new ApprovalLifecycle(store, {});
    await lifecycle.pause(id, pendingAction);
    await lifecycle.resolve(id, pendingAction.actionId);

    const resumed = await createRun({
      agents: [primaryAgent],
      appConfig,
      conversationId: id,
      signal: new AbortController().signal,
      user: { id: 'user-1', role: 'USER' } as never,
      runId: 'run-answered-2',
      hitlCapable: true,
      sessionStartSource: 'resume',
    });
    await resumed.resume(
      { answers: { reply: 'Lisbon' } },
      { version: 'v2', configurable: { thread_id: id } },
    );
    expect(server.canceled).toEqual([]);
  });

  it('does not delay Stop when the remote server never answers CancelTask', async () => {
    const live = await serveAsking();
    const sockets = new Set<Socket>();
    let cancelReceived = false;
    const proxy = createServer((req, res) => {
      if (req.url === '/.well-known/agent-card.json') {
        const port = (proxy.address() as AddressInfo).port;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'Hanging',
            description: 'Hangs',
            version: '1.0',
            capabilities: { streaming: true },
            defaultInputModes: ['text/plain'],
            defaultOutputModes: ['text/plain'],
            skills: [],
            supportedInterfaces: [
              {
                url: `http://127.0.0.1:${port}/rpc`,
                protocolBinding: 'JSONRPC',
                protocolVersion: '1.0',
              },
            ],
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        if (body.includes('CancelTask')) {
          cancelReceived = true;
          return;
        }
        const liveUrl = new URL(`${live.origin}/rpc`);
        const upstream = httpRequest(
          {
            hostname: liveUrl.hostname,
            port: liveUrl.port,
            path: liveUrl.pathname,
            method: 'POST',
            headers: { ...req.headers, host: liveUrl.host },
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode ?? 500, upstreamRes.headers);
            upstreamRes.pipe(res);
          },
        );
        upstream.end(body);
      });
    });
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const appConfig = configFor(`http://${address}/.well-known/agent-card.json`, address, {
      rpcTimeoutMs: 5000,
    });
    try {
      const pendingAction = await pauseRun(appConfig, 'convo-hang');
      const started = Date.now();
      expect((await stopPaused('convo-hang', appConfig, pendingAction)).ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
      await until(() => cancelReceived);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
