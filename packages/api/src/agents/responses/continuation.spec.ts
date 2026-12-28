import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { formatAgentMessages } from '@librechat/agents';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ToolMessage } from '@librechat/agents/langchain/messages';
import {
  createModels,
  createMethods,
  tenantStorage,
  runAsSystem,
  CLIENT_MESSAGE_SELECT,
} from '@librechat/data-schemas';
import type { Response, FunctionCallItemParam } from './types';
import {
  projectStoredResponseMessage,
  loadForegroundResponseHistory,
  bindStoredClientResults,
  saveForegroundResponseInputs,
} from './foreground';
import {
  createResponseContext,
  createResponseAggregator,
  buildAggregatedResponse,
  convertInputToMessages,
} from './service';
import {
  createStoredToolContinuation,
  storedToolContinuationReference,
  formatResponseMessages,
} from './continuation';
import { resolveApiConversationProject } from '~/projects/turn';
import { createStoredForegroundResponseReader } from './stored';
import { buildResponseInputChain } from './persistence';
import { declaredClientToolNames } from './clientTools';
import { projectReaderFor } from '~/projects/access';

const owner = { userId: '507f1f77bcf86cd799439011', tenantId: 'client-tools' };
const conversationId = '43528be3-42bb-47b8-b0e8-7cc02ef32f45';
const responseId = 'resp_client_tools';
const tools = [
  {
    type: 'function' as const,
    name: 'lookup',
    description: null,
    parameters: { type: 'object', properties: {} },
    strict: false,
  },
];
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run(owner, work);
const logger = { error: jest.fn() };
let mongo: MongoMemoryServer;
let db: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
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
  await scoped(async () => {
    await mongoose.models.User.create({
      _id: owner.userId,
      tenantId: owner.tenantId,
      email: 'client-tools@example.com',
      provider: 'local',
    });
    await db.saveConvo(
      { userId: owner.userId },
      { conversationId, endpoint: 'agents', agent_id: 'agent' },
    );
  });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

function pending(): Response {
  const context = createResponseContext(
    { model: 'agent', input: 'lookup', tools, store: true },
    responseId,
  );
  context.tools = tools;
  const aggregator = createResponseAggregator();
  for (const id of ['call_a', 'call_b'])
    aggregator.toolCalls.set(id, { id, name: 'lookup', arguments: JSON.stringify({ key: id }) });
  return buildAggregatedResponse(context, aggregator);
}
async function save(response = pending(), extra = {}) {
  return db.saveMessage(
    { userId: owner.userId },
    {
      messageId: responseId,
      conversationId,
      ...projectStoredResponseMessage(response, '00000000-0000-0000-0000-000000000000'),
      isCreatedByUser: false,
      sender: 'Agent',
      endpoint: 'agents',
      model: 'agent',
      ...extra,
    },
  );
}
const outputs = () =>
  ['call_b', 'call_a'].map((call_id) => ({
    type: 'function_call_output' as const,
    call_id,
    output: `result:${call_id}`,
  }));
const payload = () => ({ model: 'agent', previous_response_id: responseId, input: outputs() });

function appFor(
  scope = owner,
  overrides: Partial<Parameters<typeof createStoredToolContinuation>[0]> & {
    getConvo?: typeof db.getConvo;
  } = {},
) {
  const app = express();
  const dependencies = { ...db, logger, ...overrides };
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: scope.userId, tenantId: scope.tenantId } });
    tenantStorage.run(scope, next);
  });
  app.post('/', createStoredToolContinuation(dependencies), async (req, res) => {
    const reference = storedToolContinuationReference(req, scope, req.body.previous_response_id);
    if (reference) {
      const project = await resolveApiConversationProject(
        {
          ...scope,
          conversationId: reference.conversationId,
          rejectSubagentThread: true,
        },
        {
          ...dependencies,
          getChatProject: projectReaderFor({ ...scope, id: scope.userId }, db),
          logger: { ...logger, warn: jest.fn() },
          logPrefix: '[Test]',
        },
      );
      if (!project.ok) return void res.status(project.status).json({ error: project.reason });
    }
    const history = reference
      ? await loadForegroundResponseHistory(
          {
            conversationId: reference.conversationId,
            userId: scope.userId,
            previousResponseId: req.body.previous_response_id,
          },
          db,
        )
      : [];
    const sdk = formatResponseMessages(
      [
        ...history,
        ...bindStoredClientResults(
          convertInputToMessages(req.body.input),
          history,
          reference?.parentMessageId ?? '',
        ),
      ],
      declaredClientToolNames(req.body.tools),
    );
    res.json({
      reference: storedToolContinuationReference(req, scope, req.body.previous_response_id),
      foreignReferences: [
        storedToolContinuationReference(
          req,
          { ...scope, userId: 'another' },
          req.body.previous_response_id,
        ),
        storedToolContinuationReference(
          req,
          { ...scope, tenantId: 'another' },
          req.body.previous_response_id,
        ),
        storedToolContinuationReference(req, scope, 'resp_another'),
      ],
      input: req.body.input,
      tools: sdk.messages
        .filter((message) => message instanceof ToolMessage)
        .map((message) => ({ id: message.tool_call_id, content: message.content })),
    });
  });
  app.get('/:id', createStoredForegroundResponseReader({ ...db, logger }));
  return app;
}

it('retrieves the exact pending batch and replays ordered pairs without mutating the source', () =>
  scoped(async () => {
    const response = pending();
    await save(response);
    const before = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(before.body.output).toEqual(response.output);
    expect(before.body.tools).toEqual(tools);
    const historyRows = await db.getMessages(
      { user: owner.userId, conversationId },
      CLIENT_MESSAGE_SELECT,
    );
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]).not.toHaveProperty('metadata.responseReceipt');
    const continued = await request(appFor()).post('/').send(payload()).expect(200);
    expect(continued.body.reference).toEqual({ conversationId, parentMessageId: responseId });
    expect(continued.body.foreignReferences).toEqual([null, null, null]);
    expect(continued.body.tools).toEqual(
      ['call_a', 'call_b'].map((id) => ({ id, content: `result:${id}` })),
    );
    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: responseId },
      db,
    );
    expect(
      formatAgentMessages(
        history.map((message) => ({ ...message })),
        undefined,
        new Set(['lookup']),
      ).messages.filter((message) => message instanceof ToolMessage),
    ).toHaveLength(0);
    const after = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(after.body).toEqual(before.body);
  }));

describe('for a key that reaches only its own chats', () => {
  const received = { conversationId, messageId: responseId };
  async function resolve(id: string, key: object, found: typeof received | null = received) {
    const findKeyAnswer = jest.fn(async () => found);
    const read: { reference?: object; other?: () => unknown } = {};
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: owner.userId, tenantId: owner.tenantId }, ...key });
      next();
    });
    app.post(
      '/',
      createStoredToolContinuation({ getMessage: db.getMessage, findKeyAnswer, logger }),
      (req, res) => {
        read.reference = storedToolContinuationReference(req, owner, id);
        read.other = () => storedToolContinuationReference(req, owner, 'resp_another');
        res.json({});
      },
    );
    const body = { model: 'agent', input: 'Go on', previous_response_id: id };
    const { status } = await request(app).post('/').send(body);
    return { ...read, status, findKeyAnswer };
  }
  const limited = { apiKeyId: 'key-1', apiKeyOwnChatsOnly: true };
  beforeEach(() => {
    const context = createResponseContext({ model: 'agent', input: 'Hi' }, responseId);
    return scoped(() => save(buildAggregatedResponse(context, createResponseAggregator())));
  });

  it.each([conversationId, responseId, 'chatcmpl-1'])('goes on from its answer: %s', async (id) => {
    const { reference, other, findKeyAnswer } = await resolve(id, limited);
    expect(findKeyAnswer).toHaveBeenCalledWith({ user: owner.userId, keyId: 'key-1', id });
    /* A response ID names its own branch already. */
    const ownBranch = id === responseId ? undefined : true;
    expect(reference).toEqual({ conversationId, parentMessageId: responseId, ownBranch });
    expect(other).toThrow();
  });

  it('answers 404 where it received none', async () => {
    const { status, reference } = await resolve(conversationId, limited, null);
    expect(status).toBe(404);
    expect(reference).toBeUndefined();
  });

  it('reads nothing more for any other key', async () => {
    const { status, reference, other, findKeyAnswer } = await resolve(conversationId, {
      apiKeyId: 'key-1',
    });
    expect(status).toBe(200);
    expect(reference).toBeUndefined();
    expect(other?.()).toBeUndefined();
    expect(findKeyAnswer).not.toHaveBeenCalled();
  });
});

it('keeps the receipt out of the browser read, and available to the API', () =>
  scoped(async () => {
    const response = pending();
    const sealed = 'lc_reason_1.sealed';
    response.output.unshift({
      type: 'reasoning',
      id: 'rs_1',
      status: 'completed',
      summary: [],
      encrypted_content: sealed,
    });
    await save(response, { text: 'visible' });

    const [row] =
      (await db.getMessages({ user: owner.userId, conversationId }, CLIENT_MESSAGE_SELECT)) ?? [];
    expect(row.text).toBe('visible');
    expect(JSON.stringify(row)).not.toContain(sealed);
    expect(row).not.toHaveProperty('metadata.responseReceipt');

    const read = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(read.body.tools).toEqual(tools);
    expect(read.body.usage).toEqual(response.usage);
    expect(read.body.output).toEqual(response.output);

    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: responseId },
      db,
    );
    expect(history).toEqual([
      expect.objectContaining({ responseReasoning: [{ id: 'rs_1', encrypted_content: sealed }] }),
    ]);
  }));

it.each(['missing', 'malformed'])('retrieves original output for a %s tool receipt', (kind) =>
  scoped(async () => {
    const response = pending();
    await save(response);
    const path = 'metadata.responseReceipt.toolsJson';
    await mongoose.models.Message.updateOne(
      { user: owner.userId, messageId: responseId },
      kind === 'missing' ? { $unset: { [path]: 1 } } : { $set: { [path]: '{malformed' } },
    );
    const read = await request(appFor())
      .get('/' + responseId)
      .expect(200);
    expect(read.body.tools).toEqual([]);
    expect(read.body.output).toEqual(response.output);
    expect(read.body.usage).toEqual(response.usage);
  }),
);

it('does not duplicate explicitly replayed calls and preserves the original batch order', () =>
  scoped(async () => {
    const response = pending();
    await save(response);
    const calls = response.output.filter((item) => item.type === 'function_call');
    const continued = await request(appFor())
      .post('/')
      .send({ ...payload(), input: [...calls.reverse(), ...outputs()] })
      .expect(200);
    expect(
      continued.body.input
        .filter((item: FunctionCallItemParam) => item.type === 'function_call')
        .map((item: FunctionCallItemParam) => item.call_id),
    ).toEqual(['call_a', 'call_b']);
  }));

it.each(['missing', 'duplicate', 'malformed duplicate'] as const)(
  'declines a %s canonical pending row without returning a partial batch',
  (kind) =>
    scoped(async () => {
      const response = pending();
      const projected = projectStoredResponseMessage(response, 'root');
      const [first] = projected.content;
      if (first.type !== 'tool_call' || !('tool_call' in first))
        throw new Error('Fixture has no pending call');
      const duplicate =
        kind === 'malformed duplicate'
          ? { ...first, tool_call: { ...first.tool_call, name: null } }
          : first;
      await save(response, {
        content: kind === 'missing' ? [first] : [...projected.content, duplicate],
      });
      await request(appFor())
        .post('/')
        .send({ ...payload(), input: outputs().slice(1) })
        .expect(400);
      const retrieved = await request(appFor())
        .get('/' + responseId)
        .expect(200);
      expect(retrieved.body.output).toEqual([]);
    }),
);

it('replays only verified caller pairs on their own stored turn when names are reused', () =>
  scoped(async () => {
    const context = { userId: owner.userId };
    const ordinary = await db.saveMessage(context, {
      messageId: 'legacy',
      conversationId,
      parentMessageId: '00000000-0000-0000-0000-000000000000',
      isCreatedByUser: false,
      sender: 'Agent',
      endpoint: 'agents',
      model: 'agent',
      content: [
        {
          type: 'tool_call',
          tool_call: { id: 'legacy', name: 'lookup', args: '{}', output: 'the old result' },
        },
      ],
    });
    expect(ordinary?.messageId).toBe('legacy');
    const response = pending();
    await save(response, { parentMessageId: 'legacy' });
    const history = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: responseId },
      db,
    );
    const inputs = bindStoredClientResults(
      convertInputToMessages([...response.output, ...outputs()]),
      history,
      responseId,
    );
    const chain = buildResponseInputChain(inputs, responseId, history);
    await saveForegroundResponseInputs(
      { context, conversationId, agentId: 'agent', messages: chain.messages },
      db,
    );
    await db.saveMessage(context, {
      messageId: 'resp_followup',
      conversationId,
      parentMessageId: chain.parentMessageId,
      isCreatedByUser: false,
      sender: 'Agent',
      endpoint: 'agents',
      model: 'agent',
      text: 'Done',
    });
    const replay = await loadForegroundResponseHistory(
      { conversationId, userId: owner.userId, previousResponseId: 'resp_followup' },
      db,
    );
    const formatted = formatResponseMessages(replay, new Set());
    const calls = formatted.messages.filter((message) => message instanceof ToolMessage);
    expect(calls.map((call) => [call.name, call.tool_call_id, call.content])).toEqual([
      ['lookup', 'call_a', 'result:call_a'],
      ['lookup', 'call_b', 'result:call_b'],
    ]);
    expect(JSON.stringify(formatted)).not.toContain('the old result');
    expect(JSON.stringify(formatted)).not.toMatch(/client_[0-9a-f]{32}_/);
    expect(
      formatResponseMessages(replay, new Set(['lookup'])).messages.some(
        (message) => message instanceof ToolMessage && message.tool_call_id === 'legacy',
      ),
    ).toBe(true);
  }));

it.each(['none', 'partial', 'duplicate', 'unknown', 'changed', 'malformed', 'null'])(
  'rejects %s results before the execution handler',
  (kind) =>
    scoped(async () => {
      const response = pending();
      await save(response);
      let input: unknown[] = outputs();
      if (kind === 'none') input = [{ type: 'message', role: 'user', content: 'continue' }];
      if (kind === 'null') input = [null];
      if (kind === 'partial') input = outputs().slice(0, 1);
      if (kind === 'duplicate') input = [...outputs(), outputs()[0]];
      if (kind === 'unknown')
        input = [
          ...outputs(),
          { type: 'function_call_output', call_id: 'call_unknown', output: 'forged' },
        ];
      if (kind === 'changed')
        input = [
          ...response.output
            .filter((item) => item.type === 'function_call')
            .map((call) => ({ ...call, arguments: '{"changed":true}' })),
          ...outputs(),
        ];
      if (kind === 'malformed')
        input = [{ type: 'function_call_output', call_id: 'call_a', output: 42 }];
      const rejected = await request(appFor())
        .post('/')
        .send({ ...payload(), input })
        .expect(400);
      expect(rejected.body).toHaveProperty('error');
    }),
);

it.each([
  { userId: '507f1f77bcf86cd799439012', tenantId: owner.tenantId },
  { userId: owner.userId, tenantId: 'another-tenant' },
])('does not disclose another owner or tenant: %p', async (scope) => {
  await scoped(() => save());
  const app = appFor(scope);
  const denied = await request(app).post('/').send(payload()).expect(404);
  expect(JSON.stringify(denied.body)).not.toContain('call_a');
  await request(app)
    .get('/' + responseId)
    .expect(404);
});

it.each(['failed', 'cancelled', 'incomplete'] as const)('cannot continue a %s response', (status) =>
  scoped(async () => {
    await save({ ...pending(), status });
    const rejected = await request(appFor()).post('/').send(payload()).expect(400);
    expect(rejected.body).toHaveProperty('error');
  }),
);

it('cannot use a caller-submitted assistant message as a generated tool handoff', () =>
  scoped(async () => {
    await save(pending(), { isUserSubmitted: true });
    const rejected = await request(appFor()).post('/').send(payload()).expect(404);
    expect(rejected.body).toHaveProperty('error');
  }));

it('fails closed when the owning conversation has been deleted', () =>
  scoped(async () => {
    await save();
    await mongoose.models.Conversation.deleteMany({});
    const rejected = await request(appFor()).post('/').send(payload()).expect(404);
    expect(rejected.body).toHaveProperty('error');
  }));

it('returns a safe storage failure without leaking diagnostics', () =>
  scoped(async () => {
    const failure = await request(
      appFor(owner, {
        getMessage: async () => {
          throw new Error('private-storage-secret');
        },
      }),
    )
      .post('/')
      .send(payload())
      .expect(503);
    expect(JSON.stringify([failure.body, logger.error.mock.calls])).not.toContain(
      'private-storage-secret',
    );
  }));

it('keeps stateless explicit replay working', async () => {
  const calls = pending().output;
  const continued = await request(appFor())
    .post('/')
    .send({ model: 'agent', tools, input: [...calls, ...outputs()] })
    .expect(200);
  expect(continued.body.tools).toHaveLength(2);
});

it('does not hydrate a legacy call without a server-written pending receipt', () =>
  scoped(async () => {
    await save(pending(), { metadata: {} });
    const rejected = await request(appFor()).post('/').send(payload()).expect(400);
    expect(rejected.body).toHaveProperty('error');
  }));

it('does not accept caller results for an unanswered server tool', () =>
  scoped(async () => {
    await save({ ...pending(), tools: [] });
    const rejected = await request(appFor()).post('/').send(payload()).expect(400);
    expect(rejected.body).toHaveProperty('error');
  }));

it.each([false, true])(
  'reads the owned conversation once through admission and project checks: client tools=%s',
  (clientTools) =>
    scoped(async () => {
      await save(clientTools ? pending() : { ...pending(), output: [], tools: [] });
      const getConvo = jest.fn(db.getConvo);
      const response = await request(appFor(owner, { getConvo }))
        .post('/')
        .send(clientTools ? payload() : { ...payload(), input: 'Continue the conversation' })
        .expect(200);
      expect(getConvo).toHaveBeenCalledTimes(1);
      expect(getConvo).toHaveBeenCalledWith(owner.userId, conversationId);
      expect(response.body.reference).toEqual({ conversationId, parentMessageId: responseId });
    }),
);

it('still rejects a read-only subagent conversation at project admission', () =>
  scoped(async () => {
    await save();
    await mongoose.models.Conversation.updateOne(
      { user: owner.userId, conversationId },
      {
        $set: {
          subagentThread: {
            rootConversationId: 'root',
            parentConversationId: 'parent',
            parentMessageId: 'parent-message',
            parentToolCallId: 'parent-call',
            subagentType: 'child',
            subagentKind: 'agent',
            depth: 1,
          },
        },
      },
    );
    const getConvo = jest.fn(db.getConvo);
    const response = await request(appFor(owner, { getConvo }))
      .post('/')
      .send(payload())
      .expect(409);
    expect(response.body.error).toBe('read_only');
    expect(getConvo).toHaveBeenCalledTimes(1);
  }));

it('preserves the role of a non-assistant row carrying handoff metadata', () => {
  const formatted = formatResponseMessages(
    [
      {
        messageId: responseId,
        role: 'assistant',
        content: [{ type: 'text', text: 'Prior answer' }],
      },
      {
        role: 'user',
        clientToolOrigin: { responseId, callIds: ['call_a'] },
        content: [{ type: 'text', text: 'New question' }],
      },
    ],
    new Set(),
  );
  expect(formatted.messages.map((message) => message.getType())).toEqual(['ai', 'human']);
  expect(JSON.stringify(formatted.messages[0].content)).toContain('Prior answer');
  expect(JSON.stringify(formatted.messages[1].content)).toContain('New question');
});
