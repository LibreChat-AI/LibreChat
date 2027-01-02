import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { Readable } from 'node:stream';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { AIMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import {
  Providers,
  initializeModel,
  formatAgentMessages,
  captureGeminiReplayParts,
  restoreGeminiReplayParts,
} from '@librechat/agents';
import {
  createModels,
  createMethods,
  tenantStorage,
  runAsSystem,
  MemoryCheckError,
  CLIENT_MESSAGE_SELECT,
} from '@librechat/data-schemas';
import type { GoogleThoughtSignatures } from '~/endpoints/google/signatures';
import type { Response as ResponsesBody, InputItem } from './types';
import type { ServerRequest } from '~/types';
import {
  createResponsePersistence,
  createResponseTerminal,
  projectStoredResponseMessage,
  saveForegroundResponseInputs,
  requireResponseStorageWrite,
  withResponsePersistenceErrors,
  loadForegroundResponseHistory,
} from './foreground';
import {
  convertInputToMessages,
  createResponseContext,
  createResponseAggregator,
  buildAggregatedResponse,
} from './service';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { buildResponseInputChain, resolveResponseContinuation } from './persistence';
import { collectGoogleThoughtSignatures } from '~/endpoints/google/signatures';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createMappedPdf } from '~/files/documents/__tests__/maps.helper';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createKeylessText } from '~/protection/private/keys.helper';
import { prepareStoredResponseFileTurn } from '../remote/fileReplay';
import { ContentFilterError } from '~/middleware/contentFilter';
import { createStoredForegroundResponseReader } from './stored';
import { prepareResponseRunPrompt } from '../remote/prompt';
import { stopUserGenerations } from '~/user/generations';
import { createAgentRunEnvelope } from '../envelope';
import { createStoredChat } from '../openai/stored';
import { executeAgentRun } from '../remote/host';
import { responseSignatures } from './types';

const getOwnerText = createKeylessText;

const owner = { userId: '507f1f77bcf86cd799439011', tenantId: 'foreground' };
const conversationId = '43528be3-42bb-47b8-b0e8-7cc02ef32f45';
const responseId = 'resp_foreground';
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run(owner, work);
let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
const logger = { error: jest.fn() };

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  db = createMethods(mongoose);
});
beforeEach(async () => {
  jest.clearAllMocks();
  await runAsSystem(async () => {
    await Promise.all([
      mongoose.models.Message.deleteMany({}),
      mongoose.models.Conversation.deleteMany({}),
      mongoose.models.User.deleteMany({}),
    ]);
  });
  await scoped(() =>
    mongoose.models.User.create({
      _id: owner.userId,
      tenantId: owner.tenantId,
      email: 'foreground@example.com',
      provider: 'local',
    }),
  );
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

function result(): ResponsesBody {
  const context = createResponseContext(
    { model: 'agent', input: 'input', store: true },
    responseId,
  );
  const aggregator = createResponseAggregator();
  aggregator.toolCalls.set('call', { id: 'call', name: 'lookup', arguments: '{"key":"a"}' });
  aggregator.toolOutputs.set('call', 'tool-result-only-in-canonical-content');
  return buildAggregatedResponse(context, aggregator, undefined, {
    status: 'unavailable',
    currency: 'USD',
    coverage: 'none',
    reason: 'pricing_unavailable',
    calls: [
      {
        model: 'provider-model',
        modelSource: 'provider_reported',
        usageType: 'message',
        inputTokens: 2,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reason: 'pricing_unavailable',
      },
    ],
  });
}
async function save(response: ResponsesBody) {
  const context = { userId: owner.userId };
  await requireResponseStorageWrite(
    db.saveConvo(context, { conversationId, endpoint: 'agents', agent_id: 'agent' }),
    { conversationId },
  );
  const chain = buildResponseInputChain(
    [{ role: 'user' as const, content: 'input' }],
    '00000000-0000-0000-0000-000000000000',
  );
  await saveForegroundResponseInputs(
    { context, conversationId, messages: chain.messages, agentId: 'agent' },
    db,
  );
  return requireResponseStorageWrite(
    db.saveMessage(context, {
      messageId: response.id,
      conversationId,
      ...projectStoredResponseMessage(response, chain.parentMessageId),
      isCreatedByUser: false,
      sender: 'Agent',
      endpoint: 'agents',
      model: response.model,
    }),
    { conversationId, messageId: response.id },
  );
}
function appFor(
  scope = owner,
  overrides: Partial<Parameters<typeof createStoredForegroundResponseReader>[0]> = {},
) {
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: scope.userId } });
    tenantStorage.run(scope, next);
  });
  app.get('/:id', createStoredForegroundResponseReader({ ...db, logger, ...overrides }));
  return app;
}

it.each([conversationId, responseId])(
  'does not project background history through an ordinary %s read',
  (id) =>
    scoped(async () => {
      await save({ ...result(), background: true });
      await request(appFor())
        .get('/' + id)
        .expect(404);
      // A damaged full receipt cannot make its server-written background marker disappear.
      await mongoose.models.Message.updateOne(
        { user: owner.userId, messageId: responseId },
        { $set: { 'metadata.responseReceipt': { background: true } } },
      );
      const rejected = await request(appFor())
        .get('/' + id)
        .expect(404);
      expect(JSON.stringify(rejected.body)).not.toContain('tool-result-only-in-canonical-content');
    }),
);

it.each([conversationId, responseId])('preserves legacy tokenCount usage for %s', (id) =>
  scoped(async () => {
    await db.saveConvo({ userId: owner.userId }, { conversationId, endpoint: 'agents' });
    await db.saveMessage(
      { userId: owner.userId },
      {
        messageId: responseId,
        conversationId,
        text: 'Legacy reply',
        isCreatedByUser: false,
        tokenCount: 17,
        sender: 'Agent',
        endpoint: 'agents',
        model: 'agent',
      },
    );
    const read = await request(appFor())
      .get('/' + id)
      .expect(200);
    expect(read.body.usage).toMatchObject({ input_tokens: 0, output_tokens: 17, total_tokens: 17 });
    expect(read.body.accounting).toMatchObject({ status: 'unavailable', calls: [] });
  }),
);

it('keeps a blocked response readable but starts its continuation with empty history', () =>
  scoped(async () => {
    await save(result());
    await mongoose.models.Message.updateOne({ messageId: responseId }, { providerBlock: 'input' });
    const restarted = createMethods(mongoose);
    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: responseId },
      restarted,
    );
    expect(history).toEqual([]);
    const read = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(read.body.id).toBe(responseId);
    expect(JSON.stringify(read.body)).not.toContain('providerBlock');
  }));

it('keeps stored Chat Completion input rows and Responses history roles unchanged without a stop', () =>
  scoped(async () => {
    const completion = {
      id: 'chatcmpl-nostop',
      object: 'chat.completion' as const,
      created: 1720000000,
      model: 'agent',
      choices: [
        {
          index: 0,
          finish_reason: 'stop' as const,
          message: { role: 'assistant' as const, content: 'Reply' },
        },
      ],
    };
    await createStoredChat({
      req: { user: { id: owner.userId } },
      conversationId,
      model: 'agent',
      deps: {
        reserveChatPublication: db.reserveChatPublication,
        acknowledgeChatPublication: db.acknowledgeChatPublication,
        renewChatPublication: db.renewChatPublication,
        reconcileChatPublication: db.reconcileChatPublication,
        saveConvo: db.saveConvo,
        saveMessage: db.saveMessage as Parameters<
          typeof createStoredChat
        >[0]['deps']['saveMessage'],
      },
    }).answer({
      messages: [
        { role: 'system', content: 'Be brief' },
        { role: 'user', content: 'Hi' },
      ],
      response: completion,
    });
    const rows = (await db.getMessages({ user: owner.userId, conversationId })) ?? [];
    expect(rows.map((row) => row.metadata ?? null)).toEqual([null, null, null]);
    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: conversationId },
      db,
    );
    expect(history.map((row) => [row.role, row.text])).toEqual([
      ['assistant', 'Be brief'],
      ['user', 'Hi'],
      ['assistant', 'Reply'],
    ]);
  }));

it('stores canonical tool history and accounting, resolves the returned response ID and retrieves that exact turn', () =>
  scoped(async () => {
    const response = result();
    const saved = await save(response);
    expect(saved?.metadata).toMatchObject({
      responseReceipt: { accounting: response.accounting, usage: response.usage },
    });
    expect(JSON.stringify(saved?.metadata)).not.toContain('tool-result-only-in-canonical-content');
    const reference = await resolveResponseContinuation(responseId, owner.userId, db);
    expect(reference).toEqual({ conversationId, parentMessageId: responseId });
    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: responseId },
      db,
    );
    expect(history).toHaveLength(2);
    expect(history[1].content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool_call: expect.objectContaining({
            output: 'tool-result-only-in-canonical-content',
            runStepStatus: 'completed',
          }),
        }),
      ]),
    );
    const read = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(read.body).toMatchObject({
      id: responseId,
      store: true,
      accounting: response.accounting,
      usage: response.usage,
    });
    expect(read.body.output).toEqual(response.output);
  }));

it('returns citations for their original persisted text block and drops stale anchors after an edit', () =>
  scoped(async () => {
    const response = result();
    response.output = [
      {
        type: 'message',
        role: 'assistant',
        id: 'msg_cited',
        status: 'completed',
        content: [
          { type: 'output_text', text: 'First.', annotations: [], logprobs: [] },
          {
            type: 'output_text',
            text: 'Source.',
            annotations: [
              {
                type: 'url_citation',
                title: 'Source',
                url: 'https://example.org',
                start_index: 0,
                end_index: 6,
              },
              {
                type: 'file_citation',
                filename: 'reference.txt',
                file_id: 'file_source',
                index: 0,
              },
            ],
            logprobs: [],
          },
        ],
      },
    ];
    await save(response);
    const retrieve = () =>
      request(appFor())
        .get('/' + response.id)
        .expect(200);
    expect((await retrieve()).body.output).toEqual(response.output);
    await mongoose.models.Message.updateOne(
      { messageId: response.id },
      { $set: { 'content.1.text': 'Edited.' } },
    );
    const edited = (await retrieve()).body.output[0].content;
    expect(edited[1]).toMatchObject({ text: 'Edited.', annotations: [] });
    await mongoose.models.Message.updateOne(
      { messageId: response.id },
      {
        $set: {
          'metadata.responseReceipt.outputLayout.0.citations': Array.from({ length: 1000 }, () => ({
            part: 0,
            textHash: 'invalid',
            annotations: [{ type: 'garbage' }],
          })),
        },
      },
    );
    expect(
      (await retrieve()).body.output[0].content.every(
        (part: { annotations: unknown[] }) => part.annotations.length === 0,
      ),
    ).toBe(true);
    await mongoose.models.Message.updateOne(
      { messageId: response.id },
      { $set: { isUserSubmitted: true } },
    );
    await request(appFor())
      .get('/' + response.id)
      .expect(404);
  }));

it('keeps incomplete legacy tool rows out of the stored Responses output', () =>
  scoped(async () => {
    const response = result();
    const saved = await save(response);
    await mongoose.models.Message.updateOne(
      { user: owner.userId, messageId: responseId },
      {
        $set: {
          content: [
            ...(saved?.content ?? []),
            { type: 'tool_call', tool_call: { id: 'partial', name: 'existing_tool', args: '{}' } },
          ],
        },
      },
    );
    const read = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(read.body.output).toEqual(response.output);
  }));

it('retains submitted system/assistant tool replay provenance in the next selected history', () =>
  scoped(async () => {
    const context = { userId: owner.userId };
    await requireResponseStorageWrite(
      db.saveConvo(context, { conversationId, endpoint: 'agents' }),
      { conversationId },
    );
    const chain = buildResponseInputChain(
      [
        { role: 'system' as const, content: 'Caller context' },
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'tool_call',
              tool_call: {
                id: 'replay-call',
                name: 'lookup',
                args: '{}',
                output: 'caller-tool-result',
              },
            },
          ],
        },
        { role: 'user' as const, content: 'Continue' },
      ],
      '00000000-0000-0000-0000-000000000000',
    );
    await saveForegroundResponseInputs(
      { context, conversationId, messages: chain.messages, agentId: 'agent' },
      db,
    );
    const response = result();
    await requireResponseStorageWrite(
      db.saveMessage(context, {
        messageId: responseId,
        conversationId,
        ...projectStoredResponseMessage(response, chain.parentMessageId),
        isCreatedByUser: false,
        sender: 'Agent',
      }),
      { conversationId, messageId: responseId },
    );
    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: responseId },
      db,
    );
    expect(history.map((message) => message.role)).toEqual([
      'system',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(history.slice(0, 3).every((message) => message.isUserSubmitted === true)).toBe(true);
    const sdk = formatAgentMessages(
      history.map((message) => ({ ...message })),
      undefined,
      new Set(['lookup']),
    );
    expect(
      sdk.messages
        .filter((message) => message instanceof ToolMessage)
        .map((message) => message.content),
    ).toContain('caller-tool-result');
    const read = await request(appFor())
      .get('/' + chain.messages[1].messageId)
      .expect(404);
    expect(JSON.stringify(read.body)).not.toContain('caller-tool-result');
  }));

it('restores public reasoning to an opted-in model on a stored tool follow-up', () =>
  scoped(async () => {
    const response = result();
    response.output.unshift({
      id: 'reason_1',
      type: 'reasoning',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'Look up the original key.' }],
      encrypted_content: 'opaque-provider-state',
    });
    await save(response);
    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: response.id },
      db,
    );
    expect(JSON.stringify(history)).not.toContain('opaque-provider-state');
    const next = [{ role: 'user' as const, content: 'Continue' }];
    const format = (model: string, includeReasoningHistory: boolean) => {
      const primaryConfig = {
        id: 'agent',
        model,
        provider: 'custom',
        includeReasoningHistory,
        historicalToolNames: ['lookup'],
      };
      return prepareResponseRunPrompt({
        primaryConfig,
        handoffAgents: [],
        modelBoundAgents: [primaryConfig],
        previousMessages: history,
        submitted: next,
        inputMessages: next,
      }).formattedMessages;
    };
    for (const messages of [format('custom-model', true), format('deepseek-reasoner', false)]) {
      const assistant = messages.find(
        (message) => 'tool_calls' in message && message.tool_calls?.length,
      );
      expect(assistant?.additional_kwargs.reasoning_content).toBe('Look up the original key.');
      expect(messages.find((message) => message.getType() === 'tool')?.content).toBe(
        'tool-result-only-in-canonical-content',
      );
      expect(messages[messages.length - 1]?.content).toEqual([{ type: 'text', text: 'Continue' }]);
    }
    const fetch = jest.fn(async (_url: unknown, options?: RequestInit) => {
      const sent = JSON.parse(String(options?.body)).messages;
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            reasoning_content: 'Look up the original key.',
            tool_calls: [expect.objectContaining({ id: 'call' })],
          }),
          expect.objectContaining({
            role: 'tool',
            tool_call_id: 'call',
            content: 'tool-result-only-in-canonical-content',
          }),
        ]),
      );
      return Response.json({
        id: 'chat_fixture',
        model: 'deepseek-reasoner',
        object: 'chat.completion',
        created: 1,
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Done' } },
        ],
      });
    });
    const provider = initializeModel({
      provider: Providers.DEEPSEEK,
      clientOptions: {
        apiKey: 'fixture-key',
        model: 'deepseek-reasoner',
        streaming: false,
        configuration: { baseURL: 'https://fixture.invalid/v1', fetch },
      },
    });
    await provider.invoke(format('deepseek-reasoner', false));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      format('custom-model', false).every(
        (message) => !message.additional_kwargs.reasoning_content,
      ),
    ).toBe(true);
  }));

it('returns 404 for a foreign tenant or erased conversation without disclosing stored output', () =>
  scoped(async () => {
    await save(result());
    const foreign = await request(appFor({ ...owner, tenantId: 'other' }))
      .get('/' + responseId)
      .expect(404);
    expect(JSON.stringify(foreign.body)).not.toContain('tool-result');
    await mongoose.models.Conversation.deleteOne({ conversationId, user: owner.userId });
    await request(appFor())
      .get('/' + responseId)
      .expect(404);
  }));

it.each([
  null,
  'private-corrupt-content',
  { privateField: 'private-corrupt-content' },
  { type: 42 },
  { type: 'text', text: { privateField: 'private-corrupt-content' } },
])('fails closed with a safe 503 for malformed stored history %p', (part) =>
  scoped(async () => {
    await save(result());
    // Bypass schema validation to reproduce corrupt or incompatible stored data.
    const damaged = await mongoose.models.Message.collection.updateOne(
      { user: owner.userId, tenantId: owner.tenantId, messageId: responseId },
      { $set: { content: [part] } },
    );
    expect(damaged.matchedCount).toBe(1);

    const app = express();
    app.get(
      '/',
      withResponsePersistenceErrors(async (_req, res) => {
        const history = await loadForegroundResponseHistory(
          { conversationId, userId: owner.userId, previousResponseId: responseId },
          db,
        );
        res.json(history);
      }),
    );
    const read = await request(app).get('/').expect(503);
    expect(read.body).toEqual({
      error: {
        message: 'Response storage is unavailable. Please try again.',
        type: 'server_error',
        code: 'response_storage_unavailable',
        param: null,
      },
    });
    expect(JSON.stringify(read.body)).not.toContain('private-corrupt-content');
  }),
);

it('maps storage outages to a safe 503 and never returns an empty successful history', async () => {
  const failure = new Error('Authorization: Bearer private-secret');
  await expect(
    loadForegroundResponseHistory(
      { conversationId, userId: owner.userId },
      {
        getMessages: async () => {
          throw failure;
        },
      },
    ),
  ).rejects.toMatchObject({ code: 'response_storage_unavailable' });
  const read = await request(
    appFor(owner, {
      getMessage: async () => {
        throw failure;
      },
    }),
  )
    .get('/' + responseId)
    .expect(503);
  expect(JSON.stringify(read.body)).not.toContain('private-secret');
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private-secret');
});

it.each([null, undefined, { message: 'database unavailable' }, { conversationId: 'another' }])(
  'rejects a resolved unsuccessful write %p',
  async (value) => {
    await expect(
      requireResponseStorageWrite(Promise.resolve(value), { conversationId }),
    ).rejects.toMatchObject({ code: 'response_storage_unavailable' });
  },
);

async function settleTerminal(
  terminal: Pick<
    ReturnType<typeof createResponseTerminal>,
    'beforeSettle' | 'afterSettle' | 'onSettlementError'
  >,
  outcome: 'complete' | 'error' | 'refused' | 'aborted' = 'complete',
): Promise<void> {
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new InMemoryJobStore(),
    eventTransport: new InMemoryEventTransport(),
  });
  manager.initialize();
  try {
    await executeAgentRun(
      {
        envelope: createAgentRunEnvelope({
          protocol: 'responses',
          requestId: 'terminal-unit',
          receivedAt: Date.now(),
          principal: { id: owner.userId },
          payload: { model: 'agent', input: '' },
        }),
        runId: responseId,
        conversationId,
        captureTerminalOutcome: true,
        isPrincipalActive: async () => true,
        execute: async (execution) => {
          if (outcome === 'error') throw new Error('provider failed');
          if (outcome === 'refused')
            throw new ContentFilterError({
              detectorId: 'pii-pattern',
              ruleId: 'bearer_header',
              label: 'Bearer token',
              source: 'message',
              field: 'text',
              provenance: 'tool',
              fragmentId: 'message',
              fragmentPath: '/text',
            });
          if (outcome === 'aborted')
            await manager.abortJob(responseId, {
              expectedCreatedAt: execution.createdAt,
              awaitProviderDrain: false,
            });
        },
        handleExecutionError: () => undefined,
        beforeSettle: terminal.beforeSettle,
        afterSettle: terminal.afterSettle,
        onSettlementError: terminal.onSettlementError,
      },
      { manager },
    );
  } finally {
    await manager.destroy();
  }
}

it.each([
  ['fails', 'error', 1],
  ['is refused by the content policy', 'refused', 0],
] as const)('keeps the turn of a stored run that %s: %s', async (_name, outcome, kept) => {
  const response = result();
  const context = createResponseContext({ model: 'agent', input: '' }, response.id);
  const terminal = createResponseTerminal({ context, requestedStore: true, logger });
  const saveFailed = jest.fn(async () => undefined);
  terminal.open({ saveFailed, prepare: jest.fn(), afterCommit: jest.fn() });
  await settleTerminal(terminal, outcome);
  expect(saveFailed).toHaveBeenCalledTimes(kept);
});

it.each([true, false])(
  'publishes storage truth after settlement and keeps notification failure separate: requested=%s',
  async (requestedStore) => {
    const response = result();
    const context = createResponseContext({ model: 'agent', input: '' }, response.id);
    const terminal = createResponseTerminal({ context, requestedStore, logger });
    const publish = jest.fn();
    const saveResult = jest.fn(async () => ({ conversationId, messageId: response.id }));
    terminal.stage({
      fail: jest.fn(),
      response,
      save: saveResult,
      afterStore: async () => {
        throw new Error('private-secret');
      },
      publish,
    });
    expect(publish).not.toHaveBeenCalled();
    await settleTerminal(terminal);
    expect(saveResult).toHaveBeenCalledTimes(requestedStore ? 1 : 0);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ store: requestedStore }));
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private-secret');
  },
);

it.each([false, true])(
  'retains provider output but reports store false on a failed optional save (handoff=%s)',
  async (handoff) => {
    const response = result();
    if (handoff) {
      response.tools = [{ type: 'function', name: 'lookup' }];
      response.output = response.output.filter((item) => item.type === 'function_call');
    }
    const context = createResponseContext({ model: 'agent', input: '' }, response.id);
    const terminal = createResponseTerminal({ context, requestedStore: true, logger });
    const publish = jest.fn();
    terminal.stage({
      fail: jest.fn(),
      response,
      save: async () => {
        throw new Error('storage outage');
      },
      publish,
    });
    await settleTerminal(terminal);
    expect(publish).toHaveBeenCalledWith({ ...response, store: false });
  },
);

it.each(['stop', 'complete'] as const)(
  'persists a pending handoff only after %s wins the terminal claim',
  (winner) =>
    scoped(async () => {
      const manager = new GenerationJobManagerClass();
      manager.configure({
        jobStore: new InMemoryJobStore(),
        eventTransport: new InMemoryEventTransport(),
      });
      manager.initialize();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const base = result();
      const response: ResponsesBody = {
        ...base,
        tools: [{ type: 'function', name: 'lookup' }],
        output: base.output.filter((item) => item.type === 'function_call'),
      };
      const terminal = createResponseTerminal({
        context: createResponseContext({ model: 'agent', input: '' }, responseId),
        requestedStore: true,
        logger,
      });
      const publish = jest.fn();
      const fail = jest.fn();
      const write = jest.fn(async () => {
        started.resolve();
        await release.promise;
        return save(response);
      });
      terminal.stage({ response, save: write, publish, fail });
      const running = executeAgentRun(
        {
          envelope: createAgentRunEnvelope({
            protocol: 'responses',
            requestId: 'stop-handoff',
            receivedAt: Date.now(),
            principal: { id: owner.userId, tenantId: owner.tenantId },
            payload: { model: 'agent', input: 'lookup' },
          }),
          runId: responseId,
          conversationId,
          captureTerminalOutcome: true,
          isPrincipalActive: async () => true,
          execute: async () => undefined,
          beforeSettle: async (execution, error) => {
            terminal.beforeSettle(execution, error);
            if (winner === 'stop')
              expect(
                (
                  await manager.abortJob(responseId, {
                    expectedCreatedAt: execution.createdAt,
                    awaitProviderDrain: false,
                  })
                ).success,
              ).toBe(true);
          },
          afterSettle: terminal.afterSettle,
        },
        { manager },
      );
      void running.catch(() => undefined);
      try {
        if (winner === 'stop') {
          await running;
          expect(write).not.toHaveBeenCalled();
          expect(publish).not.toHaveBeenCalled();
          expect(fail).toHaveBeenCalledWith(
            expect.objectContaining({ code: 'response_execution_cancelled' }),
          );
          expect(await db.getMessage({ user: owner.userId, messageId: responseId })).toBeNull();
        } else {
          await Promise.race([
            started.promise,
            running.then(() => {
              throw new Error('The response drained before the handoff write');
            }),
          ]);
          const job = await manager.getJob(responseId);
          expect(job?.status).toBe('complete');
          expect(publish).not.toHaveBeenCalled();
          expect(
            await manager.getCleanupBlockingJobIdsForUser(owner.userId, owner.tenantId),
          ).toContain(responseId);
          expect(
            (
              await manager.abortJob(responseId, {
                expectedCreatedAt: job?.createdAt,
                awaitProviderDrain: false,
              })
            ).failureReason,
          ).toBe('already_settled');
          release.resolve();
          await running;
          expect(write).toHaveBeenCalledTimes(1);
          expect(publish).toHaveBeenCalledWith(expect.objectContaining({ store: true }));
          expect(
            (
              await request(appFor())
                .get('/' + responseId)
                .expect(200)
            ).body.output,
          ).toEqual(response.output);
        }
      } finally {
        release.resolve();
        await running.catch(() => undefined);
        await manager.destroy();
      }
    }),
);

it.each(['error', 'cancelled'])(
  'does not save or publish a staged success after %s',
  async (outcome) => {
    const response = result();
    const terminal = createResponseTerminal({
      context: createResponseContext({ model: 'agent', input: '' }, response.id),
      requestedStore: true,
      logger,
    });
    const saveResult = jest.fn();
    const publish = jest.fn();
    terminal.stage({ fail: jest.fn(), response, save: saveResult, publish });
    await settleTerminal(terminal, outcome === 'cancelled' ? 'aborted' : 'error');
    expect(saveResult).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  },
);

it('cannot restage a completed foreground result and repeat persistence', async () => {
  const response = result();
  const terminal = createResponseTerminal({
    context: createResponseContext({ model: 'agent', input: '' }, response.id),
    requestedStore: true,
    logger,
  });
  const saveResult = jest.fn(async () => ({ conversationId, messageId: response.id }));
  const publish = jest.fn();
  const frame = { response, save: saveResult, publish, fail: jest.fn() };
  terminal.stage(frame);
  await settleTerminal(terminal);
  expect(() => terminal.stage(frame)).toThrow('already staged');
  expect(saveResult).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(1);
});

it('fails closed if a caller skips the tracked-write phase', async () => {
  const response = result();
  const terminal = createResponseTerminal({
    context: createResponseContext({ model: 'agent', input: '' }, response.id),
    requestedStore: true,
    logger,
  });
  const saveResult = jest.fn();
  const publish = jest.fn();
  const fail = jest.fn();
  terminal.stage({ response, save: saveResult, publish, fail });
  await terminal.afterSettle({ terminalOutcome: 'complete' }, undefined);
  expect(saveResult).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(fail).toHaveBeenCalledWith(
    expect.objectContaining({ code: 'response_execution_unavailable' }),
  );
});

it('keeps foreground storage inside the account-erasure cleanup barrier', () =>
  scoped(async () => {
    const manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore: new InMemoryJobStore(),
      eventTransport: new InMemoryEventTransport(),
    });
    manager.initialize();
    let enteredSave!: () => void;
    let releaseSave!: () => void;
    const saving = new Promise<void>((resolve) => {
      enteredSave = resolve;
    });
    const writeGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const response = result();
    const terminal = createResponseTerminal({
      context: createResponseContext({ model: 'agent', input: '' }, response.id),
      requestedStore: true,
      logger,
    });
    const publish = jest.fn();
    const run = executeAgentRun(
      {
        envelope: createAgentRunEnvelope({
          protocol: 'responses',
          requestId: 'erase-foreground',
          receivedAt: Date.now(),
          principal: { id: owner.userId, tenantId: owner.tenantId },
          payload: { model: 'agent', input: 'input' },
        }),
        runId: response.id,
        conversationId,
        captureTerminalOutcome: true,
        isPrincipalActive: db.isSubagentOwnerAdmissible,
        execute: async () => {
          terminal.stage({
            response,
            save: async (value) => {
              enteredSave();
              await writeGate;
              return save(value);
            },
            publish,
            fail: jest.fn(),
          });
        },
        beforeSettle: terminal.beforeSettle,
        afterSettle: terminal.afterSettle,
        onSettlementError: terminal.onSettlementError,
      },
      { manager },
    );
    void run.catch(() => undefined);
    let cleanup: Promise<void> | undefined;
    try {
      await saving;
      expect(await manager.getCleanupBlockingJobIdsForUser(owner.userId, owner.tenantId)).toContain(
        response.id,
      );
      let enteredAbort!: () => void;
      const stopping = new Promise<void>((resolve) => {
        enteredAbort = resolve;
      });
      const abort = manager.abortJob.bind(manager);
      jest.spyOn(manager, 'abortJob').mockImplementation(async (...args) => {
        enteredAbort();
        return abort(...args);
      });
      let erased = false;
      cleanup = (async () => {
        await db.beginAgentTriggerUserDeletion(owner.userId, new Date());
        await stopUserGenerations(owner.userId, owner.tenantId, manager);
        await db.deleteConvos(owner.userId, {}, { allowEmpty: true });
        await db.deleteMessages({ user: owner.userId });
        await db.deleteUserById(owner.userId);
        erased = true;
      })();
      void cleanup.catch(() => undefined);
      await stopping;
      expect(erased).toBe(false);
      releaseSave();
      await Promise.all([run, cleanup]);
      expect(publish).not.toHaveBeenCalled();
      await runAsSystem(async () => {
        expect(await mongoose.models.Message.countDocuments({ user: owner.userId })).toBe(0);
        expect(await mongoose.models.Conversation.countDocuments({ user: owner.userId })).toBe(0);
        expect(await mongoose.models.User.countDocuments({ _id: owner.userId })).toBe(0);
      });
    } finally {
      releaseSave();
      await Promise.allSettled([run, cleanup ?? Promise.resolve()]);
      await manager.destroy();
    }
  }));

it('persists mcpServerName on stored responses and turn intents without leaking it over GET', () =>
  scoped(async () => {
    const toolName = 'gitlab-get_mcp_server_version_mcp_bar';
    const context = createResponseContext(
      { model: 'agent', input: 'input', store: true },
      responseId,
    );
    const aggregator = createResponseAggregator();
    aggregator.toolCalls.set('call_mcp', { id: 'call_mcp', name: toolName, arguments: '{}' });
    aggregator.toolOutputs.set('call_mcp', '17.0');
    const response = buildAggregatedResponse(context, aggregator);
    const chain = buildResponseInputChain(
      [{ role: 'user' as const, content: 'input' }],
      '00000000-0000-0000-0000-000000000000',
    );
    const persistence = createResponsePersistence(
      {
        request: { user: { id: owner.userId } },
        conversationId,
        agentId: 'agent',
        agent: { id: 'agent', name: 'Agent' },
        messages: chain.messages,
        parentMessageId: chain.parentMessageId,
        mcpIdentityRoots: [{ accessibleMcpServerNames: ['bar', 'version_mcp_bar'] }],
        mcpServerNames: new Map([['call_mcp', 'bar']]),
      },
      {
        saveConvo: db.saveConvo,
        saveMessage: async (ctx, msg, opts) => {
          const saved = await db.saveMessage(ctx, msg, opts);
          return saved
            ? { conversationId: saved.conversationId, messageId: saved.messageId }
            : null;
        },
        announceReply: jest.fn().mockResolvedValue(undefined),
        resolveTitle: () => 'Title',
        traceFields: jest.fn().mockResolvedValue({}),
      },
    );

    const turnIntent = JSON.parse(await persistence.prepare(response));
    expect(turnIntent.mcpServerNames).toEqual({ call_mcp: 'bar' });

    await persistence.saveConversation();
    await persistence.saveInput();
    await persistence.saveOutput(response);

    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: responseId },
      db,
    );
    expect(history[1].content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool_call: expect.objectContaining({
            id: 'call_mcp',
            name: toolName,
            mcpServerName: 'bar',
          }),
        }),
      ]),
    );

    const read = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(read.body.output[0]).not.toHaveProperty('mcpServerName');
  }));

it.each([
  ['the time its prompts are dated by', '2026-08-25T10:00:00.123Z'],
  ['now, without one', undefined],
])('saves a new conversation as started at %s', (_label, conversationCreatedAt) =>
  scoped(async () => {
    const response = buildAggregatedResponse(
      createResponseContext({ model: 'agent', input: 'input', store: true }, responseId),
      createResponseAggregator(),
    );
    const persistence = createResponsePersistence(
      {
        request: { user: { id: owner.userId }, conversationCreatedAt },
        conversationId,
        agentId: 'agent',
        agent: { id: 'agent', name: 'Agent' },
        messages: [],
        parentMessageId: '00000000-0000-0000-0000-000000000000',
      },
      {
        saveConvo: db.saveConvo,
        saveMessage: jest.fn(),
        announceReply: jest.fn(),
        resolveTitle: () => 'Title',
        traceFields: jest.fn().mockResolvedValue({}),
      },
    );
    const before = Date.now();
    await persistence.saveConversation();
    await persistence.saveConversation();
    const saved = await mongoose.models.Conversation.findOne({ conversationId }).lean<{
      createdAt: Date;
      updatedAt: Date;
    }>();
    if (conversationCreatedAt) expect(saved?.createdAt.toISOString()).toBe(conversationCreatedAt);
    else expect(saved?.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(saved?.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
    /** A recovery that stores the conversation instead reads the same time. */
    expect(JSON.parse(await persistence.prepare(response)).conversationCreatedAt).toBe(
      conversationCreatedAt,
    );
  }),
);

it.each(['text/plain', 'application/pdf'])('rechecks %s on replay', async (type) => {
  await scoped(async () => {
    const expiredAt = new Date(Date.now() + 3600000);
    const pdf = type === 'application/pdf';
    const bytes = pdf ? createMappedPdf() : Buffer.from('works');
    const fileId = new mongoose.Types.ObjectId().toString();
    await mongoose.models.File.collection.insertOne({
      file_id: fileId,
      user: new mongoose.Types.ObjectId(owner.userId),
      tenantId: owner.tenantId,
      filename: pdf ? 'report.pdf' : 'note.txt',
      type,
      bytes: bytes.length,
      llmDeliveryPath: 'text',
      pdfGaps: pdf ? { total: 4, missing: 1, ranges: [[2, 2]] } : undefined,
      filepath: fileId,
      source: 'local',
      trashedAt: null,
    });
    const config = { provider: 'anthropic', endpoint: 'anthropic' };
    const read = jest.fn(async () => Readable.from([bytes]));
    const host = {
      getOwnerText,
      req: { config: {} } as ServerRequest,
      principal: owner,
      primaryConfig: config,
      recipients: [config],
      getOwnedFiles: db.getOwnedFiles,
      getStrategyFunctions: () => ({ getDownloadStream: read }),
    };
    const input: InputItem[] = [
      { role: 'user', content: [{ type: 'input_file', file_id: fileId }] },
    ];
    const submitted = convertInputToMessages(input);
    const chain = buildResponseInputChain(submitted, '00000000-0000-0000-0000-000000000000');
    const initial = await prepareStoredResponseFileTurn({
      input,
      submitted,
      chain: chain.messages,
      history: [],
      store: true,
      conversationId,
      host,
    });
    await saveForegroundResponseInputs(
      {
        context: { userId: owner.userId, expiredAt },
        conversationId,
        messages: initial.messages,
        agentId: 'agent',
      },
      db,
    );
    const filter = { conversationId, user: owner.userId };
    expect((await db.getMessages(filter))?.[0]).not.toHaveProperty('responseFileReplay');
    expect((await db.getMessages(filter, CLIENT_MESSAGE_SELECT))?.[0]).not.toHaveProperty(
      'responseFileReplay',
    );
    const durable = (await db.getMessages(filter, '+responseFileReplay'))?.[0];
    expect(durable?.files?.[0]).toMatchObject({ file_id: fileId });
    expect(durable?.files?.[0]).not.toHaveProperty('pdfGaps');
    expect(durable?.responseFileReplay).toMatch(/^v1:/);
    expect(durable?.expiredAt).toEqual(expiredAt);
    const previous = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId },
      db,
    );
    const next = {
      input: 'continue',
      submitted: convertInputToMessages('continue'),
      chain: [],
      history: previous,
      store: false,
      conversationId,
      host,
    };
    expect((await prepareStoredResponseFileTurn(next)).previousMessages[0].content).toEqual(
      initial.submitted[0].content,
    );
    await mongoose.models.File.collection.updateOne(
      { file_id: fileId },
      { $set: { trashedAt: new Date() } },
    );
    read.mockClear();
    await expect(prepareStoredResponseFileTurn(next)).rejects.toMatchObject({ status: 404 });
    expect(read).not.toHaveBeenCalled();
    await mongoose.models.Message.collection.updateOne(
      { messageId: chain.messages[0].messageId },
      { $set: { expiredAt: new Date(Date.now() - 100) } },
    );
    await expect(
      loadForegroundResponseHistory({ conversationId, userId: owner.userId }, db),
    ).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});

it('gives Gemini the signatures of its stored answer in the next turn', async () => {
  await scoped(async () => {
    const native = [{ text: 'Works', thoughtSignature: 'signature' }];
    const output = new AIMessage('Works');
    captureGeminiReplayParts(output, native);
    const signatures: GoogleThoughtSignatures = {};
    collectGoogleThoughtSignatures(signatures, output);
    const response: ResponsesBody = {
      ...result(),
      output: [
        {
          type: 'message',
          id: 'msg_signed',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Works', annotations: [], logprobs: [] }],
        },
      ],
      [responseSignatures]: signatures,
    };
    await mongoose.models.Message.create({
      ...projectStoredResponseMessage(response, '00000000-0000-0000-0000-000000000000'),
      messageId: responseId,
      conversationId,
      user: owner.userId,
      tenantId: owner.tenantId,
      isCreatedByUser: false,
      endpoint: 'agents',
    });
    const previousMessages = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId },
      db,
    );
    const submitted = convertInputToMessages('And now?');
    const prompt = (provider: Providers) =>
      prepareResponseRunPrompt({
        primaryConfig: { id: 'agent', provider },
        handoffAgents: [],
        modelBoundAgents: [{ id: 'agent', provider }],
        previousMessages,
        requestInput: 'And now?',
        submitted,
        inputMessages: submitted,
      }).formattedMessages.filter((message) => message.getType() === 'ai');
    expect(prompt(Providers.GOOGLE).map((message) => restoreGeminiReplayParts(message))).toEqual([
      native,
    ]);
    expect(JSON.stringify(prompt(Providers.ANTHROPIC))).not.toContain('signature');
  });
});

it.each([
  ['goes on without the start of its chat', new Error('connection lost'), undefined],
  [
    'fails when what it stored may hold a changed memory',
    new MemoryCheckError(undefined),
    'throws',
  ],
])('a turn %s', async (_what, error, outcome) => {
  const persistence = createResponsePersistence(
    {
      request: { user: { id: new mongoose.Types.ObjectId().toString() } },
      conversationId: crypto.randomUUID(),
      agentId: 'agent',
      agent: { id: 'agent', name: 'Agent' },
      messages: [],
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      turnContext: { storeAnchor: () => Promise.reject(error) },
    },
    {
      saveConvo: jest.fn(),
      saveMessage: jest.fn(),
      announceReply: jest.fn(),
      resolveTitle: () => 'Title',
      traceFields: jest.fn().mockResolvedValue({}),
    },
  );
  const saving = persistence.saveInput();
  await (outcome ? expect(saving).rejects.toBe(error) : expect(saving).resolves.toBeUndefined());
});
