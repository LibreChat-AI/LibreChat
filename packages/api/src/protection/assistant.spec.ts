import winston from 'winston';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { createServer } from 'node:http';
import { AIMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import { baseLogFormat, createModels, logger, tenantStorage } from '@librechat/data-schemas';
import {
  FileSources,
  StepTypes,
  ContentTypes,
  outputProtectionSchema,
  setPiiRegexProgramSizer,
} from 'librechat-data-provider';
import {
  GraphEvents,
  Providers,
  createContentAggregator,
  ProviderTextProtectionError,
  formatAgentMessages,
} from '@librechat/agents';
import type { MessageDeltaEvent, RunStep, TPayload } from '@librechat/agents';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AssistantReplayFrame } from './assistant';
import type { ResumeState } from '~/types/stream';
import {
  admitAssistantRequest,
  rejectProtectedAssistantSteer,
  isInteractiveAssistantRequest,
  allowsAssistantSideEffects,
  runAssistantSideEffect,
  createAssistantProtection,
  inspectAssistantHistory,
  settleAssistantPrefix,
  processAssistantStream,
  authorizeAssistantPersistence,
  protectAssistantDeltas,
  createAssistantReplayGuard,
  projectAssistantReplayEvent,
  assistantBatchJob,
  authorizeAssistantResume,
} from './assistant';
import {
  createTerminalRunErrorObserver,
  getUserFacingGenerationError,
  hasGenerationContentProtection,
} from '~/agents/failures/terminal';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { createModelBoundChatModelCallback } from '~/middleware/modelBoundContent';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { getPiiRegexProgramSize } from './programSize';
import { asTurn } from '~/agents/chat/turn.helper';
import { createRun } from '~/agents/run';

const marker = 'private phrase example';
const config = {
  outputProtection: {
    version: 1 as const,
    assistantText: {
      starterPatterns: [],
      customPatterns: [{ id: 'private', label: 'Private phrase', regex: marker }],
      timeoutMs: 5_000,
    },
  },
};
const allowed = 'This is an approved answer.';
const appConfig = {
  config,
  fileStrategy: FileSources.local,
  imageOutputType: 'png',
} satisfies NonNullable<Parameters<typeof createRun>[0]['appConfig']>;
const writeChunk = (res: ServerResponse, delta: object, reason: string | null = null) => {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'gpt-4o-mini',
      choices: [{ index: 0, delta, finish_reason: reason }],
    })}\n\n`,
  );
};

beforeAll(() => setPiiRegexProgramSizer(getPiiRegexProgramSize));

async function fixture(
  parts: (string | Record<string, unknown>)[],
  hold?: Promise<void>,
  rejection?: object,
  finishWithText = false,
) {
  const outbound: string[] = [];
  let started!: () => void;
  const firstChunk = new Promise<void>((resolve) => {
    started = resolve;
  });
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    outbound.push(Buffer.concat(chunks).toString());
    if (rejection != null) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rejection));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [index, content] of parts.entries()) {
      writeChunk(
        res,
        {
          ...(index === 0 && { role: 'assistant' }),
          ...(typeof content === 'string' ? { content } : content),
        },
        finishWithText && index === parts.length - 1 ? 'stop' : null,
      );
      if (index === 0) {
        started();
        await hold;
      }
    }
    if (!finishWithText) writeChunk(res, {}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const agent = {
    id: 'agent_text',
    name: 'Text agent',
    description: '',
    created_at: 0,
    avatar: null,
    provider: Providers.OPENAI,
    model: 'gpt-4o-mini',
    model_parameters: {
      model: 'gpt-4o-mini',
      temperature: null,
      maxContextTokens: null,
      max_context_tokens: null,
      max_output_tokens: null,
      top_p: null,
      frequency_penalty: null,
      presence_penalty: null,
      apiKey: 'test-key',
      configuration: { baseURL: `http://127.0.0.1:${address.port}/v1` },
      useResponsesApi: false,
    },
  };
  return {
    firstChunk,
    outbound,
    agent,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function setup(
  agent: Awaited<ReturnType<typeof fixture>>['agent'],
  {
    reasoning,
    onStep,
    ...options
  }: Partial<Parameters<typeof createRun>[0]> & {
    reasoning?: jest.Mock;
    onStep?: () => Promise<void>;
  } = {},
  manager?: GenerationJobManagerClass,
) {
  const { contentParts, aggregateContent } = createContentAggregator();
  const streamId = 'assistant-output';
  if (manager != null) {
    const job = await manager.createJob(streamId, 'owner', streamId);
    // The chat controller registers the same mutable aggregation array on its job.
    manager.setContentParts(
      streamId,
      contentParts as NonNullable<(typeof contentParts)[number]>[],
      job.createdAt,
    );
  }
  const delta = jest.fn(async (_event: string, data: unknown) => {
    aggregateContent({ event: GraphEvents.ON_MESSAGE_DELTA, data: data as MessageDeltaEvent });
    await manager?.emitChunk(streamId, {
      event: GraphEvents.ON_MESSAGE_DELTA,
      data: { ...(data as MessageDeltaEvent) },
    });
  });
  const controller = new AbortController();
  const messages = options.messages ?? [new HumanMessage('Please explain.')];
  const user = new (createModels(mongoose).User)({ tenantId: 'tenant-a' });
  Object.defineProperty(user, 'id', { value: 'owner' });
  const run = await createRun({
    agents: [agent],
    signal: controller.signal,
    interactiveAssistant: true,
    user,
    tokenCounter: () => 1,
    messages,
    appConfig,
    customHandlers: {
      [GraphEvents.ON_RUN_STEP]: {
        handle: async (_event, data) => {
          aggregateContent({ event: GraphEvents.ON_RUN_STEP, data: data as RunStep });
          await onStep?.();
        },
      },
      [GraphEvents.ON_MESSAGE_DELTA]: { handle: delta },
      ...(reasoning && { [GraphEvents.ON_REASONING_DELTA]: { handle: reasoning } }),
    },
    ...options,
  });
  return {
    run,
    contentParts,
    delta,
    resume: () => manager?.getResumeState(streamId),
    controller,
    stream: (tenantId = 'tenant-a', userId = 'owner') =>
      tenantStorage.run({ tenantId, userId }, () =>
        processAssistantStream(run, { messages }, { version: 'v2', signal: controller.signal }),
      ),
  };
}

function jobManager() {
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new InMemoryJobStore(),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  manager.initialize();
  return manager;
}

it('withholds replay when policy or scope is missing and admits a fresh authorized attachment', () => {
  const job: Parameters<typeof authorizeAssistantResume>[1] = {
    streamId: 'conversation',
    createdAt: 1,
    metadata: { userId: 'owner', tenantId: 'tenant-a', assistantProtected: true },
  };
  const user = { id: 'owner', tenantId: 'tenant-a' };
  const req = { config: appConfig, user };
  const delta = (text: string): AssistantReplayFrame => ({
    event: 'on_message_delta',
    data: { delta: { content: [{ type: 'text', text }] } },
  });
  const state: ResumeState = {
    runSteps: [],
    aggregatedContent: [{ type: ContentTypes.TEXT, text: allowed }],
  };
  expect(authorizeAssistantResume({ user }, job, state)).toBeNull();
  expect(
    authorizeAssistantResume({ ...req, user: { ...user, tenantId: 'tenant-b' } }, job, state),
  ).toBeNull();
  const blocked = createAssistantReplayGuard(req, job);
  expect(blocked(delta('private '))).toBe(false);
  expect(blocked(delta('phrase example'))).toBe(false);
  expect(blocked(delta(allowed))).toBe(false);
  const legacy = { ...job, metadata: { userId: user.id, tenantId: user.tenantId } };
  expect(projectAssistantReplayEvent(req, legacy, delta('private '))).toBeNull();
  expect(projectAssistantReplayEvent(req, legacy, delta('phrase example'))).toBeNull();
  expect(
    projectAssistantReplayEvent(req, legacy, {
      sync: true,
      resumeState: state,
      pendingEvents: [delta('private ')],
    }),
  ).toMatchObject({ resumeState: { aggregatedContent: [] }, pendingEvents: [] });
  expect(
    createAssistantReplayGuard(req, legacy)({ final: true, responseMessage: { text: marker } }),
  ).toBe(false);
  const fresh = createAssistantReplayGuard(req, job);
  expect(fresh({ sync: true, resumeState: state, pendingEvents: [] })).toBe(true);
  expect(fresh({ final: true, responseMessage: { text: allowed } })).toBe(true);
  const batched: NonNullable<Parameters<typeof assistantBatchJob>[0]> = {
    config: {
      outputProtection: {
        version: 1,
        assistantText: {
          ...config.outputProtection.assistantText,
          batching: { batchBytes: 128, flushMs: 25 },
        },
      },
    },
  };
  const certified = { ...job, metadata: { ...job.metadata, ...assistantBatchJob(batched) } };
  expect(projectAssistantReplayEvent({ config: batched, user }, certified, delta(allowed))).toEqual(
    delta(allowed),
  );
  expect(
    projectAssistantReplayEvent(
      { config: batched, user },
      {
        ...certified,
        metadata: { ...certified.metadata, assistantPolicyDigest: 'old' },
      },
      delta(allowed),
    ),
  ).toBeNull();
  expect(
    createAssistantReplayGuard(
      req,
      legacy,
    )({ final: true, responseMessage: { text: allowed, unfinished: true } }),
  ).toBe(false);
});

it('projects only turn identity from unchecked legacy snapshots on status and sync', () => {
  const job: Parameters<typeof authorizeAssistantResume>[1] = {
    streamId: 'chat',
    createdAt: 1,
    metadata: { userId: 'owner', tenantId: 'tenant-a', responseMessageId: 'reply' },
  };
  const req = { config: appConfig, user: { id: 'owner', tenantId: 'tenant-a' } };
  const replayEvents = [{ event: 'on_run_step_delta', data: marker }];
  const state: ResumeState = {
    runSteps: [
      {
        id: 'step',
        index: 0,
        type: StepTypes.TOOL_CALLS,
        stepDetails: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [
            {
              id: 'call',
              type: 'function',
              function: { name: 'tool', arguments: marker, output: marker },
            },
          ],
        },
      },
    ],
    titleEvent: { event: 'title', data: { title: marker } },
    replayEvents,
    userMessage: { messageId: 'request', parentMessageId: 'parent', text: marker },
    aggregatedContent: [{ type: ContentTypes.TEXT, text: marker }],
  };
  const projected = authorizeAssistantResume(req, job, state);
  expect(projected).toEqual({
    runSteps: [],
    aggregatedContent: [],
    conversationId: 'chat',
    responseMessageId: 'reply',
    userMessage: { messageId: 'request', parentMessageId: 'parent', conversationId: 'chat' },
  });
  expect(
    projectAssistantReplayEvent(req, job, {
      sync: true,
      resumeState: state,
      pendingEvents: replayEvents,
    }),
  ).toEqual({
    sync: true,
    resumeState: projected,
    pendingEvents: [],
  });
});

it('allows an authenticated empty abort terminal but not unchecked partial prose', () => {
  const job: Parameters<typeof authorizeAssistantResume>[1] = {
    streamId: 'chat',
    createdAt: 1,
    metadata: { userId: 'owner', tenantId: 'tenant-a', assistantProtected: true },
  };
  const req = { config: appConfig, user: { id: 'owner', tenantId: 'tenant-a' } };
  const event: AssistantReplayFrame = {
    final: true,
    aborted: true,
    responseMessage: { unfinished: true, text: '', content: [] },
  };
  expect(createAssistantReplayGuard(req, job)(event)).toBe(true);
  expect(
    createAssistantReplayGuard({ ...req, user: { ...req.user, tenantId: 'tenant-b' } }, job)(event),
  ).toBe(false);
  expect(createAssistantReplayGuard({ user: req.user }, job)(event)).toBe(false);
  expect(
    createAssistantReplayGuard(
      req,
      job,
    )({ ...event, responseMessage: { ...event.responseMessage, text: allowed } }),
  ).toBe(false);
});

it('keeps the mark of a person who stopped the reply on a replayed terminal', () => {
  const job: Parameters<typeof projectAssistantReplayEvent>[1] = {
    streamId: 'chat',
    createdAt: 1,
    metadata: { userId: 'owner', tenantId: 'tenant-a', assistantProtected: true },
  };
  const req = { config: appConfig, user: { id: 'owner', tenantId: 'tenant-a' } };
  const replay = (finish_reason: string) =>
    projectAssistantReplayEvent(req, job, {
      final: true,
      aborted: true,
      responseMessage: { unfinished: true, text: '', content: [], finish_reason },
    });
  expect(replay('cancelled')).toMatchObject({ responseMessage: { finish_reason: 'cancelled' } });
  expect(replay(marker)).not.toHaveProperty('responseMessage.finish_reason');
});

it('does not append a clean-looking delta without SDK release evidence', () => {
  const append = jest.fn();
  const protection = createAssistantProtection(config.outputProtection.assistantText);
  const handler = protectAssistantDeltas(protection, 'run', { handle: append });
  expect(() =>
    handler.handle(GraphEvents.ON_MESSAGE_DELTA, {
      id: 'message',
      delta: { content: [{ type: 'text', text: allowed }] },
    }),
  ).toThrow(ProviderTextProtectionError);
  expect(append).not.toHaveBeenCalled();
});

it('rejects unsafe or cross-tenant assistant writes and allows a fresh clean projection', () => {
  const owner = { id: 'owner', tenantId: 'tenant-a' };
  const row = { messageId: 'reply', conversationId: 'chat', text: allowed };
  const save = jest.fn();
  const write = (
    candidate: Parameters<typeof authorizeAssistantPersistence>[3],
    user = owner.id,
  ) => {
    authorizeAssistantPersistence(appConfig, owner, user, candidate);
    save(candidate);
  };
  expect(() => write({ ...row, text: marker })).toThrow(ProviderTextProtectionError);
  expect(() => write({ ...row, tenantId: 'tenant-b' })).toThrow(ProviderTextProtectionError);
  expect(() => write(row, 'another-owner')).toThrow(ProviderTextProtectionError);
  expect(() => write({ ...row, content: [{ type: 'think', think: marker }] })).toThrow(
    ProviderTextProtectionError,
  );
  expect(() => authorizeAssistantPersistence(undefined, owner, owner.id, row, true)).toThrow(
    expect.objectContaining({ code: 'unavailable' }),
  );
  expect(save).not.toHaveBeenCalled();
  write(row);
  expect(save).toHaveBeenCalledWith(row);
});

it('persists and replays fixed failure notices without approving adjacent unchecked prose', () => {
  const user = { id: 'owner', tenantId: 'tenant-a' };
  const notice = { type: 'error', error: JSON.stringify({ type: 'assistant_output_withheld' }) };
  const reply = {
    messageId: 'reply',
    conversationId: 'chat',
    content: [{ type: 'text', text: allowed }, notice],
  };
  const destinations: NonNullable<Parameters<typeof authorizeAssistantPersistence>[5]>[] = [
    'persisted_message',
    'interactive_output',
  ];
  for (const destination of destinations) {
    const check = (content: object[]) =>
      authorizeAssistantPersistence(
        appConfig,
        user,
        user.id,
        { ...reply, content },
        true,
        destination,
      );
    expect(() => check(reply.content)).not.toThrow();
    expect(() => check([notice])).not.toThrow();
    expect(() => check([{ ...notice, private: marker }])).toThrow(ProviderTextProtectionError);
    expect(() => check([{ ...notice, error: marker }])).toThrow(ProviderTextProtectionError);
    expect(() => check([{ type: 'text', text: marker }, notice])).toThrow(
      ProviderTextProtectionError,
    );
  }
});

it('validates only the implemented output scope', () => {
  expect(outputProtectionSchema.safeParse(config.outputProtection).success).toBe(true);
  for (const output of [
    { ...config.outputProtection, version: 2 },
    { ...config.outputProtection, toolText: {} },
    { version: 1, assistantText: { timeoutMs: 0 } },
    { version: 1, assistantText: { timeoutMs: 10, starterPatterns: [] } },
    { version: 1, assistantText: { timeoutMs: 10, action: 'redact' } },
  ]) {
    expect(outputProtectionSchema.safeParse(output).success).toBe(false);
  }
});

it('only marks requests admitted by the authenticated interactive router', () => {
  const next = jest.fn();
  const json = jest.fn();
  const response = { status: jest.fn(() => ({ json })) };
  const request = { method: 'POST', path: '/', body: { text: 'Hello' }, config: { config } };
  const admit = (value: object) =>
    admitAssistantRequest(
      value as Parameters<typeof admitAssistantRequest>[0],
      response as unknown as Parameters<typeof admitAssistantRequest>[1],
      next,
    );
  expect(isInteractiveAssistantRequest(request)).toBe(false);
  admit(request);
  expect(next).toHaveBeenCalledTimes(1);
  expect(isInteractiveAssistantRequest(request)).toBe(true);
  for (const rejected of [
    { ...request, path: '/resume' },
    { ...request, ...asTurn({ triggered: true }, request) },
    { ...request, ...asTurn({ scheduled: true }, request) },
    { ...request, body: { text: 'Hello', files: ['file'] } },
  ]) {
    admit(rejected);
    expect(isInteractiveAssistantRequest(rejected)).toBe(false);
  }
  expect(json).toHaveBeenCalledTimes(4);
  expect(json).toHaveBeenLastCalledWith(
    expect.objectContaining({ code: 'assistant_output_unsupported' }),
  );
});

it('refuses steering for all protected profiles, using the client queue code', () => {
  const policy = config.outputProtection.assistantText;
  const batching = { batchBytes: 128, flushMs: 25 };
  const profiles = [
    policy,
    { ...policy, batching, starterPatterns: undefined },
    { ...policy, batching, customPatterns: [{ ...policy.customPatterns[0], regex: '^private' }] },
    { ...policy, batching },
  ];
  const next = jest.fn();
  const json = jest.fn();
  const response = { status: jest.fn(() => ({ json })) };
  for (const assistantText of profiles) {
    const request: Parameters<typeof rejectProtectedAssistantSteer>[0] = {
      config: { config: { outputProtection: { version: 1, assistantText } } },
    };
    rejectProtectedAssistantSteer(request, response, next);
  }
  rejectProtectedAssistantSteer({}, response, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(response.status).toHaveBeenCalledTimes(profiles.length);
  expect(response.status).toHaveBeenCalledWith(501);
  expect(json).toHaveBeenCalledWith({ code: 'STEER_UNSUPPORTED' });
});

it('settles batched failures while preserving existing finish metadata', () => {
  const providerTextProtection = createAssistantProtection({
    ...config.outputProtection.assistantText,
    batching: { batchBytes: 128, flushMs: 25 },
  });
  const run = { Graph: { providerTextProtection } };
  const error = new ProviderTextProtectionError('blocked');
  const fields = { finish_reason: 'length' };
  const notice = '{"type":"assistant_output_blocked"}';
  expect(settleAssistantPrefix(undefined, error, fields)).toEqual({ fields });
  expect(settleAssistantPrefix(run, error, fields)).toEqual({ fields, notice });
  expect(settleAssistantPrefix(run, error)).toEqual({
    fields: { finish_reason: 'assistant_output_blocked' },
    notice,
  });
  expect(settleAssistantPrefix(run, new Error('provider failed'))).toEqual({
    fields: { finish_reason: 'assistant_output_failed' },
  });
});

it('suppresses auxiliary producers only when protection is required', () => {
  const start = jest.fn(() => 'started');
  expect(allowsAssistantSideEffects({ config })).toBe(false);
  expect(runAssistantSideEffect({ config }, start)).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
  expect(allowsAssistantSideEffects(undefined, false)).toBe(false);
  expect(runAssistantSideEffect(undefined, start)).toBe('started');
  expect(start).toHaveBeenCalledTimes(1);
});

describe('assistant history inspection', () => {
  const text = (value: string) => ({ type: 'text' as const, text: value });

  it('inspects each nonempty assistant message once and leaves user text to the input policy', () => {
    const policy = createAssistantProtection(config.outputProtection.assistantText);
    const inspect = jest.fn(policy.inspect);
    const messages = [
      new HumanMessage(marker),
      new HumanMessage({ content: [text(marker), text('more user text')] }),
      new AIMessage(''),
      new AIMessage({ content: [text(''), text('')] }),
      new AIMessage('plain text'),
      new AIMessage({ content: [text('single block')] }),
      new AIMessage({ content: [text(''), text('two '), text(''), text('blocks')] }),
    ];

    inspectAssistantHistory({ ...policy, inspect }, messages, new AbortController().signal);

    expect(inspect.mock.calls.map(([input]) => input.content)).toEqual([
      'plain text',
      'single block',
      'two blocks',
    ]);
  });

  it('charges multipart and plain assistant text to the same history budget', () => {
    const policy = createAssistantProtection(config.outputProtection.assistantText);
    const inspect = jest.fn(policy.inspect);
    const messages = [
      new AIMessage('abc'),
      new HumanMessage({ content: [text('not charged to the assistant budget')] }),
      new AIMessage({ content: [text('de'), text('f')] }),
    ];
    const signal = new AbortController().signal;

    inspectAssistantHistory({ ...policy, inspect, maxAttemptBytes: 24 }, messages, signal);
    expect(inspect.mock.calls.map(([input]) => input.content)).toEqual(['abc', 'def']);

    inspect.mockClear();
    expect(() =>
      inspectAssistantHistory({ ...policy, inspect, maxAttemptBytes: 23 }, messages, signal),
    ).toThrow(expect.objectContaining({ code: 'overflow' }));
    expect(inspect.mock.calls.map(([input]) => input.content)).toEqual(['abc']);
  });

  it('rejects non-text user history without running the assistant detector', () => {
    const policy = createAssistantProtection(config.outputProtection.assistantText);
    const inspect = jest.fn(policy.inspect);
    const history = new HumanMessage({
      content: [
        text('user text'),
        { type: 'image_url', image_url: 'https://example.invalid/image' },
      ],
    });

    expect(() =>
      inspectAssistantHistory({ ...policy, inspect }, [history], new AbortController().signal),
    ).toThrow(expect.objectContaining({ code: 'unsupported' }));
    expect(inspect).not.toHaveBeenCalled();
  });
});

it('withholds clean assistant text from the wrong tenant and permits a fresh owner run', async () => {
  const provider = await fixture([allowed]);
  const manager = jobManager();
  try {
    const first = await setup(provider.agent, {}, manager);
    await expect(first.stream('tenant-b')).rejects.toMatchObject({ code: 'blocked' });
    expect(first.delta).not.toHaveBeenCalled();
    expect(JSON.stringify(await first.resume())).not.toContain(allowed);
    const next = await setup(provider.agent);
    await next.stream();
    expect(next.delta).toHaveBeenCalled();
  } finally {
    await provider.close();
  }
});

it('streams an approved prefix, then aborts a blocked batch without committing the reply', async () => {
  const prefix = 'A safe reply. '.repeat(12);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider = await fixture([prefix, 'private phrase ', 'example'], hold);
  const manager = jobManager();
  try {
    const appConfig: Parameters<typeof createRun>[0]['appConfig'] = {
      config: {
        outputProtection: {
          ...config.outputProtection,
          assistantText: {
            ...config.outputProtection.assistantText,
            batching: { batchBytes: 128, flushMs: 25 },
          },
        },
      },
      fileStrategy: FileSources.local,
      imageOutputType: 'png' as const,
    };
    const { delta, resume, stream } = await setup(provider.agent, { appConfig }, manager);
    const result = stream().catch((error: unknown) => error);
    for (let attempts = 0; delta.mock.calls.length === 0 && attempts < 100; attempts++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(delta.mock.calls.length).toBeGreaterThan(0);
    release();
    expect(await result).toMatchObject({ code: 'blocked' });
    const replay = JSON.stringify(await resume());
    expect(replay).toContain('A safe reply.');
    expect(replay).not.toContain('private phrase');
    expect(provider.outbound).toHaveLength(1);
  } finally {
    release();
    await Promise.all([provider.close(), manager.destroy()]);
  }
});

describe('delivery of batched text', () => {
  const batched = (batchBytes = 128) => {
    const assistantText = {
      ...config.outputProtection.assistantText,
      batching: { batchBytes, flushMs: 25 },
    };
    return {
      config: { outputProtection: { ...config.outputProtection, assistantText } },
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
    } satisfies Parameters<typeof createRun>[0]['appConfig'];
  };
  const shown = (parts: Awaited<ReturnType<typeof setup>>['contentParts']) =>
    parts.map((part) => (part != null && 'text' in part ? part.text : '')).join('');

  /** Runs the real gate and the real delivery check in an order that the test chooses. */
  async function scripted(
    script: (turn: {
      check: (content: string, signal?: AbortSignal) => unknown;
      deliver: (text: string) => Promise<void>;
    }) => Promise<void>,
    appConfig: Parameters<typeof createRun>[0]['appConfig'] = batched(),
  ) {
    const provider = await fixture([]);
    try {
      const { run, contentParts, stream } = await setup(provider.agent, { appConfig });
      const policy = run.Graph?.providerTextProtection;
      const handler = run.Graph?.handlerRegistry?.getHandler(GraphEvents.ON_MESSAGE_DELTA);
      const step = { type: StepTypes.MESSAGE_CREATION, message_creation: { message_id: 'reply' } };
      const attempt = new AbortController().signal;
      jest.spyOn(run, 'processStream').mockImplementation(async () => {
        await run.Graph?.handlerRegistry
          ?.getHandler(GraphEvents.ON_RUN_STEP)
          ?.handle(GraphEvents.ON_RUN_STEP, {
            id: 'step',
            index: 0,
            type: StepTypes.MESSAGE_CREATION,
            stepDetails: step,
            usage: null,
          } as RunStep);
        await script({
          check: (content, signal = attempt) =>
            policy?.inspect({
              version: 1,
              content,
              target: { source: 'message', field: 'text', provenance: 'model' },
              signal,
            }),
          deliver: async (text) =>
            handler?.handle(GraphEvents.ON_MESSAGE_DELTA, {
              id: 'step',
              delta: { content: [{ type: ContentTypes.TEXT, text }] },
            }),
        });
        return undefined;
      });
      await stream();
      return shown(contentParts);
    } finally {
      await provider.close();
    }
  }
  const first = 'The first sentence of this answer is long enough. ';
  const held = first.slice(-(marker.length - 1));
  const released = first.slice(0, first.length - held.length);
  const second = `${held}The second one follows.`;
  const refused = expect.objectContaining({ code: 'blocked' });

  it('delivers the first text when the rest was checked before its step was announced', async () => {
    const appConfig = batched();
    const checks = jest.spyOn(
      createAssistantProtection(appConfig.config.outputProtection.assistantText),
      'inspect',
    );
    const text = 'This answer is long enough to be released before the reply has ended. ';
    const provider = await fixture([text], undefined, undefined, true);
    try {
      const { contentParts, stream } = await setup(provider.agent, {
        appConfig,
        onStep: async () => {
          while (checks.mock.calls.length < 2) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
        },
      });
      await stream();
      expect(shown(contentParts)).toBe(text);
    } finally {
      await provider.close();
    }
  });

  it('delivers checked text in order, also when a later check came first', async () => {
    const text = await scripted(async ({ check, deliver }) => {
      check(first);
      check(second);
      await deliver(released);
      await deliver(second);
    });
    expect(text).toBe(`${first}The second one follows.`);
  });

  it('takes one delivery that covers the end of one check and the start of the next', async () => {
    const text = await scripted(async ({ check, deliver }) => {
      check(first);
      await deliver(released.slice(0, 10));
      check(second);
      await deliver(released.slice(10) + second.slice(0, 30));
      await deliver(second.slice(30));
    });
    expect(text).toBe(`${first}The second one follows.`);
  });

  it('refuses text that was not checked, or not in that place', async () => {
    await scripted(async ({ check, deliver }) => {
      await expect(deliver('Never checked.')).rejects.toEqual(refused);
      check(first);
      check(second);
      await expect(deliver('Never checked.')).rejects.toEqual(refused);
      await expect(deliver(second)).rejects.toEqual(refused);
      await expect(deliver(`${released}${second} More.`)).rejects.toEqual(refused);
      expect(check(`${second} ${marker}`)).toMatchObject({ ok: false });
      await expect(deliver(`${released}${second} ${marker}`)).rejects.toEqual(refused);
    });
  });

  it('delivers each checked text once', async () => {
    const text = await scripted(async ({ check, deliver }) => {
      check(first);
      check(second);
      await deliver(released);
      await expect(deliver(released)).rejects.toEqual(refused);
      await deliver(second);
      await expect(deliver(second)).rejects.toEqual(refused);
      await expect(deliver(held)).rejects.toEqual(refused);
    });
    expect(text).toBe(`${first}The second one follows.`);
  });

  it('drops what an earlier attempt left undelivered', async () => {
    const text = await scripted(async ({ check, deliver }) => {
      check(first);
      check('Another attempt.', new AbortController().signal);
      await expect(deliver(released)).rejects.toEqual(refused);
      await deliver('Another attempt.');
    });
    expect(text).toBe('Another attempt.');
  });

  it('stops when a check does not continue the one before', async () => {
    await scripted(async ({ check }) => {
      check(first);
      expect(check('Something else entirely.')).toMatchObject({
        ok: false,
        error: { code: 'incompatible' },
      });
    });
  });

  it('keeps two answers under one policy apart', async () => {
    const appConfig = batched();
    let release!: () => void;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const one = scripted(async ({ check, deliver }) => {
      check('Answer one.');
      await both;
      await expect(deliver('Answer two.')).rejects.toEqual(refused);
      await deliver('Answer one.');
    }, appConfig);
    const two = scripted(async ({ check, deliver }) => {
      check('Answer two.');
      release();
      await deliver('Answer two.');
    }, appConfig);
    expect(await Promise.all([one, two])).toEqual(['Answer one.', 'Answer two.']);
  });

  it('keeps only the latest check without batching', async () => {
    const text = await scripted(async ({ check, deliver }) => {
      check(first);
      check(allowed);
      await expect(deliver(first)).rejects.toEqual(refused);
      await deliver(allowed);
    }, appConfig);
    expect(text).toBe(allowed);
  });

  it('delivers repeated and paired characters unchanged across many checks', async () => {
    const text = `${'a'.repeat(60)} ${'😀'.repeat(45)} ${'ab '.repeat(30)}`;
    const parts = Array.from({ length: Math.ceil(text.length / 7) }, (_, n) =>
      text.slice(n * 7, n * 7 + 7),
    );
    const provider = await fixture(parts);
    try {
      const { contentParts, delta, stream } = await setup(provider.agent, {
        appConfig: batched(42),
      });
      await stream();
      expect(shown(contentParts)).toBe(text);
      expect(delta.mock.calls.length).toBeGreaterThan(5);
    } finally {
      await provider.close();
    }
  });
});

it('reuses approved batched prose on the next provider call', async () => {
  const text = 'With Paris as your base, you can visit Versailles.';
  const provider = await fixture(['With Paris ', 'as your base, you can visit Versailles.']);
  try {
    const appConfig: Parameters<typeof createRun>[0]['appConfig'] = {
      config: {
        outputProtection: {
          ...config.outputProtection,
          assistantText: {
            ...config.outputProtection.assistantText,
            batching: { batchBytes: 128, flushMs: 25 },
          },
        },
      },
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
    };
    const first = await setup(provider.agent, { appConfig });
    await first.stream();
    expect(JSON.stringify(first.contentParts)).toContain(text);
    const { messages } = formatAgentMessages([
      { role: 'user', content: 'Please explain.' },
      { role: 'assistant', content: first.contentParts as TPayload[number]['content'] },
      { role: 'user', content: 'Follow up.' },
    ]);
    const next = await setup(provider.agent, { appConfig, messages });
    await next.stream();
    expect(provider.outbound).toHaveLength(2);
    expect(provider.outbound[1]).toContain(text);
  } finally {
    await provider.close();
  }
});

it('falls back to whole-reply inspection for defaults, regex features and mixed rules', () => {
  const base = {
    ...config.outputProtection.assistantText,
    batching: { batchBytes: 128, flushMs: 25 },
  };
  expect(createAssistantProtection(base).batching).toMatchObject({ maxMatchChars: marker.length });
  expect(
    createAssistantProtection({ ...base, starterPatterns: undefined }).batching,
  ).toBeUndefined();
  for (const regex of ['^secret', 'secret[0-9]{2}', 'secret.*end', 'secret\\b', 'secret$']) {
    expect(
      createAssistantProtection({
        ...base,
        customPatterns: [...base.customPatterns, { id: 'other', label: 'Other', regex }],
      }).batching,
    ).toBeUndefined();
  }
});

it('withholds a match spanning provider chunks from deltas and run content', async () => {
  const provider = await fixture(['Here is the private ', 'phrase example.']);
  const manager = jobManager();
  try {
    const { contentParts, delta, resume, stream } = await setup(provider.agent, {}, manager);
    const error = await stream().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'blocked' });
    expect(delta).not.toHaveBeenCalled();
    expect(JSON.stringify(contentParts)).not.toContain('private ');
    expect(JSON.stringify(await resume())).not.toContain('private ');
    expect(getUserFacingGenerationError(error, { config }, 'fallback')).toBe(
      '{"type":"assistant_output_withheld"}',
    );
    expect(provider.outbound).toHaveLength(1);
  } finally {
    await Promise.all([provider.close(), manager.destroy()]);
  }
});

it('rejects a non-text provider payload before emitting any chat content', async () => {
  const provider = await fixture([{ reasoning: 'Unapproved control text' }, allowed]);
  const manager = jobManager();
  const reasoning = jest.fn();
  try {
    const { delta, resume, stream } = await setup(provider.agent, { reasoning }, manager);
    await expect(stream()).rejects.toMatchObject({ code: 'unsupported' });
    expect(reasoning).not.toHaveBeenCalled();
    expect(delta).not.toHaveBeenCalled();
    expect(JSON.stringify(await resume())).not.toContain('Unapproved control text');
    expect(provider.outbound).toHaveLength(1);
  } finally {
    await Promise.all([provider.close(), manager.destroy()]);
  }
});

it('emits approved text and sends it back as assistant history on the next turn', async () => {
  const provider = await fixture(['This is an ', 'approved answer.']);
  const manager = jobManager();
  try {
    const first = await setup(provider.agent, {}, manager);
    await first.stream();
    expect(JSON.stringify(first.delta.mock.calls)).toContain(allowed);
    expect(JSON.stringify(first.contentParts)).toContain(allowed);
    expect(JSON.stringify(await first.resume())).toContain(allowed);
    const saved = JSON.parse(JSON.stringify(first.contentParts)) as TPayload[number]['content'];
    const { messages } = formatAgentMessages([
      { role: 'user', content: 'First question.' },
      { role: 'assistant', content: saved },
      { role: 'user', content: 'Follow up.' },
    ]);
    const second = await setup(provider.agent, { messages });
    await second.stream();
    expect(provider.outbound).toHaveLength(2);
    expect(JSON.parse(provider.outbound[1]).messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'assistant', content: [{ type: 'text', text: allowed }] }),
      ]),
    );
  } finally {
    await Promise.all([provider.close(), manager.destroy()]);
  }
});

it('admits no provider call from an unsupported caller or unchecked history', async () => {
  const provider = await fixture([allowed]);
  try {
    await expect(setup(provider.agent, { interactiveAssistant: false })).rejects.toMatchObject({
      code: 'unsupported',
    });
    await expect(
      setup(provider.agent, { messages: [new AIMessage(marker)] }),
    ).rejects.toMatchObject({ code: 'blocked' });
    const multipart = new AIMessage({
      content: [
        { type: 'text', text: 'private ' },
        { type: 'text', text: 'phrase example' },
      ],
    });
    await expect(setup(provider.agent, { messages: [multipart] })).rejects.toMatchObject({
      code: 'blocked',
    });
    expect(provider.outbound).toHaveLength(0);
  } finally {
    await provider.close();
  }
});

it('still applies the existing native model-input policy before provider execution', async () => {
  const provider = await fixture([allowed]);
  try {
    const { stream } = await setup(provider.agent, {
      messages: [new HumanMessage(marker)],
      modelCallbacks: [
        createModelBoundChatModelCallback({
          filters: {
            messages: {
              pii: {
                fields: ['text'],
                starterPatterns: [],
                customPatterns: [{ id: 'private', label: 'Private phrase', regex: marker }],
              },
            },
          },
        }),
      ],
    });
    await expect(stream()).rejects.toBeDefined();
    expect(provider.outbound).toHaveLength(0);
  } finally {
    await provider.close();
  }
});

it('does not release a pending reply after Stop', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider = await fixture(['This is an ', 'approved answer.'], held);
  try {
    const { controller, contentParts, delta, stream } = await setup(provider.agent);
    const pending = stream().catch((error: unknown) => error);
    await provider.firstChunk;
    controller.abort();
    release();
    await pending;
    expect(delta).not.toHaveBeenCalled();
    expect(JSON.stringify(contentParts)).not.toContain('This is an');
  } finally {
    release();
    await provider.close();
  }
});

it('logs only safe terminal diagnostics when the provider rejects an assistant-protected run', async () => {
  const body = 'synthetic provider body';
  const stack = 'synthetic provider stack';
  const alias = 'synthetic provider error alias';
  const rejection = {
    error: { message: `Provider echoed ${marker}`, body, stack, error: { message: alias } },
  };
  const provider = await fixture([], undefined, rejection);
  const lines: string[] = [];
  const capture = new winston.transports.Stream({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    }),
    // Same formatter as the production error-file transport, with an in-memory sink.
    format: winston.format.combine(baseLogFormat, winston.format.json()),
  });
  const protectionEnabled = hasGenerationContentProtection(appConfig);
  const observer = createTerminalRunErrorObserver({
    logger,
    protectionEnabled,
    responseMessageId: '78847296-b174-4127-a342-78efa427d4a5',
    source: '[assistant protection test]',
  });

  logger.add(capture);
  try {
    expect(protectionEnabled).toBe(true);
    const { stream } = await setup(provider.agent, {
      messages: [new HumanMessage(marker)],
      modelCallbacks: [observer.modelCallback],
    });
    await expect(
      stream().catch((error: unknown) => {
        observer.log(error);
        throw error;
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(marker),
      stack: expect.stringContaining(marker),
      error: rejection.error,
    });

    expect(provider.outbound).toHaveLength(1);
    expect(provider.outbound[0]).toContain(marker);
    const output = lines.join('');
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: '[assistant protection test] Upstream model error',
        status: 400,
        errorCode: 'UPSTREAM_MODEL_ERROR',
        errorOrigin: 'model_provider',
        traceId: '3a90048362ec9a2e717c6b77769b9a54',
      }),
    );
    for (const value of [marker, body, stack, alias]) {
      expect(output).not.toContain(value);
    }
    expect(output).not.toMatch(/"(?:body|response|stack|error|cause|errors|exception)"\s*:/);
  } finally {
    logger.remove(capture);
    await provider.close();
  }
});

it('does not inspect a reply when the policy is absent', async () => {
  const provider = await fixture([marker]);
  try {
    const { delta, stream } = await setup(provider.agent, { appConfig: undefined });
    await stream();
    expect(JSON.stringify(delta.mock.calls)).toContain(marker);
  } finally {
    await provider.close();
  }
});
