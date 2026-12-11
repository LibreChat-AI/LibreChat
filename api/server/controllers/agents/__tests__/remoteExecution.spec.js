/** Exercising the public in-process entry uses a real graph and an in-memory job store.
 * Only deployment services, database methods and the model transport are fixtures. */
jest.mock('~/models', () => ({
  getAgent: jest.fn(),
  getConvo: jest.fn(),
  isSubagentOwnerAdmissible: jest.fn(async () => true),
  getUserById: jest.fn(async () => null),
  getRoleByName: jest.fn(async () => null),
  getFiles: jest.fn(async () => []),
  getMessages: jest.fn(async () => []),
  getConvoFiles: jest.fn(async () => []),
  getProjectFiles: jest.fn(async () => []),
  getConvoExcludedFiles: jest.fn(async () => []),
  getToolFilesByIds: jest.fn(async () => []),
  getUserKey: jest.fn(async () => null),
  getUserKeyValues: jest.fn(async () => []),
  getValueKey: jest.fn(async () => null),
  getFormattedMemories: jest.fn(async () => []),
  getMultiplier: jest.fn(() => 1),
  getCacheMultiplier: jest.fn(() => 1),
  bulkInsertTransactions: jest.fn(async () => {}),
  updateBalance: jest.fn(async () => {}),
  reserveChatPublication: jest.fn(),
  renewChatPublication: jest.fn(),
  acknowledgeChatPublication: jest.fn(),
  reconcileChatPublication: jest.fn(),
  saveConvo: jest.fn(async (_context, fields) => fields),
  saveMessage: jest.fn(async (_context, value) => value),
}));
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: async () => ({}) }));
jest.mock('~/config', () => ({
  getMCPManager: () => ({}),
  getMCPServersRegistry: () => ({ ensureConfigServers: async () => ({}) }),
}));
jest.mock('~/server/controllers/ModelController', () => ({
  getEndpointModelsConfig: async (_req, endpoint) => ({ [endpoint]: ['gpt-4o-mini'] }),
}));
jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    ...actual,
    createRun: jest.fn(async (options) => {
      const run = await actual.createRun(options);
      run.processStream = jest.fn(run.processStream.bind(run));
      const { FakeChatModel } = require('@librechat/agents');
      class MeteredModel extends FakeChatModel {
        async *_streamResponseChunks(...args) {
          let last;
          for await (const chunk of super._streamResponseChunks(...args)) {
            if (last) yield last;
            last = chunk;
          }
          if (last) {
            last.message.usage_metadata = { input_tokens: 3, output_tokens: 4, total_tokens: 7 };
            yield last;
          }
        }
      }
      run.Graph.overrideModel = new MeteredModel({
        ...(mockToolCalls.length && { toolCalls: mockToolCalls }),
        responses: ['Portable model response'],
        sleep: 1,
      });
      return run;
    }),
  };
});
const { Readable, Writable } = require('node:stream');
const {
  createAgentRunEnvelope,
  createForegroundResponseRuntime,
  createNativeRemoteAgentServices,
  createRun,
  GenerationJobManager,
  InMemoryJobStore,
  InMemoryEventTransport,
} = require('@librechat/api');
const db = require('~/models');
const { createDelegatedToolFixture } = require('./fixtures/remoteTools');
let mockToolCalls = [];
const { executeRemoteAgent } = require('../remoteExecution');

const user = { id: 'fixture-owner', role: 'USER', tenantId: 'fixture-tenant' };
const agent = {
  id: 'agent_fixture',
  provider: 'openAI',
  model: 'gpt-4o-mini',
  tools: [],
  model_parameters: { model: 'gpt-4o-mini' },
};
const config = {
  endpoints: { agents: { allowedProviders: ['openAI'], capabilities: [] } },
  fileConfig: {},
  interfaceConfig: {},
};

function makeFixture(protocol, stream, store, granted) {
  const requestId = 'request-' + protocol + '-' + stream;
  const conversationId = 'conversation-' + requestId;
  const payload =
    protocol === 'responses'
      ? { model: agent.id, input: 'Hello', stream, store }
      : { model: agent.id, messages: [{ role: 'user', content: 'Hello' }], stream, store };
  const envelope = createAgentRunEnvelope({
    protocol,
    payload,
    principal: user,
    requestId,
    receivedAt: 1000,
  });
  const frames = [];
  const writer = new Writable({
    write(chunk, _encoding, done) {
      frames.push(chunk.toString());
      done();
    },
  });
  const json = jest.fn();
  const output = {
    writer,
    json,
    beginStream: jest.fn(),
    end: () => writer.end(),
    error: (...args) => {
      throw Error('Unexpected protocol failure ' + JSON.stringify(args));
    },
    fail: (failure) => {
      throw Error(failure.message);
    },
    executionError: (error) => {
      throw error;
    },
    createRuntime: () =>
      createForegroundResponseRuntime({
        responseId: 'resp_portable_' + stream,
        resolveContinuation: async () => ({ conversationId, parentMessageId: 'parent' }),
      }),
  };
  const openFile = jest.fn(async () => Readable.from(['works']));
  const options = {
    user,
    appConfig: granted?.config ?? config,
    keyId: granted?.keyId,
    grantHost: granted?.authority ?? { prepareContext: jest.fn() },
    getEndpointModels: async (endpoint) => ({ [endpoint]: [agent.model] }),
    canCreateSkill: async () => false,
    catalog: granted?.catalog ?? {
      definitions: async () => ({ toolDefinitions: [] }),
      instances: async () => ({ loadedTools: [] }),
    },
    enrichTools: ({ result }) => result,
    toolEnd: () => async () => {},
    responseToolEnd: () => async () => {},
    provisionFiles: () => async () => {},
    summarizationHandlers: () => ({}),
    getConfigServers: async () => ({}),
    openFile,
  };
  const services = createNativeRemoteAgentServices(envelope, options);
  jest.spyOn(services, 'prepareGrant');
  return { host: { services, output }, envelope, frames, json, openFile };
}

describe('remote execution using an in-process host', () => {
  const priorKey = process.env.OPENAI_API_KEY;
  beforeAll(() => {
    process.env.OPENAI_API_KEY = 'test';
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
      cleanupOnComplete: false,
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
    });
    GenerationJobManager.initialize();
  });
  afterAll(async () => {
    await GenerationJobManager.destroy();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    mockToolCalls = [];
    db.getAgent.mockImplementation(async ({ id }) => (id === agent.id ? { ...agent } : null));
  });
  it('refuses a changed role before allocating native services and accepts a role-less historical envelope', () => {
    const { envelope } = makeFixture('responses', false, false);
    const options = { user: { ...user, role: 'ADMIN' }, appConfig: config };
    expect(() => createNativeRemoteAgentServices(envelope, options)).toThrow(
      'runtime role does not match',
    );
    const historical = { ...envelope, principal: { ...envelope.principal } };
    delete historical.principal.role;
    expect(createNativeRemoteAgentServices(historical, options).user.role).toBe('ADMIN');
  });

  it('renders invalid Responses reasoning through the native error output before model creation', async () => {
    const { envelope, host } = makeFixture('responses', false, false);
    host.output.error = jest.fn();
    envelope.payload.input = [
      { type: 'reasoning', id: 'rs_invalid', encrypted_content: 'invalid', summary: [] },
      { role: 'user', content: 'continue' },
    ];
    await executeRemoteAgent(envelope, host);
    expect(host.output.error).toHaveBeenCalledWith(
      400,
      expect.any(String),
      'invalid_request',
      'invalid_reasoning_continuation',
    );
    expect(createRun).not.toHaveBeenCalled();
  });

  it.each(['chat.completions', 'responses'])(
    'releases the %s host after a protocol failure',
    async (protocol) => {
      const { envelope, host } = makeFixture(protocol, false, false);
      const release = jest.spyOn(host.services, 'release');
      db.getAgent.mockRejectedValueOnce(new Error('fixture read failed'));
      await expect(executeRemoteAgent(envelope, host)).rejects.toThrow('fixture read failed');
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it('publishes retained direct Chat to native Mongo under the authenticated owner and tenant', async () => {
    const { MongoMemoryReplSet } = require('mongodb-memory-server');
    const { Mongoose } = require('mongoose');
    const { tenantStorage, createMethods, createModels } = require('@librechat/data-schemas');
    const { createStoredChatReader } = require('@librechat/api');
    const { envelope, host, json } = makeFixture('chat.completions', false, true);
    await expect(
      tenantStorage.run({ tenantId: 'different-org' }, () => executeRemoteAgent(envelope, host)),
    ).rejects.toThrow(/scope/);
    expect(db.reserveChatPublication).not.toHaveBeenCalled();

    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const connection = new Mongoose();
    try {
      createModels(connection);
      await connection.connect(mongo.getUri());
      const native = createMethods(connection);
      for (const operation of [
        'reserveChatPublication',
        'renewChatPublication',
        'acknowledgeChatPublication',
        'reconcileChatPublication',
        'saveConvo',
        'saveMessage',
      ]) {
        db[operation].mockImplementation(native[operation]);
      }
      await executeRemoteAgent(envelope, host);
      const completion = json.mock.calls[0][0];
      const terminal = await connection.connection.collection('messages').findOne({
        messageId: completion.id,
        user: user.id,
        tenantId: user.tenantId,
      });
      expect(terminal.chatCompletionReceipt.version).toBe(1);
      const parent = await connection.connection.collection('conversations').findOne({
        conversationId: terminal.conversationId,
        user: user.id,
        tenantId: user.tenantId,
      });
      expect(parent.messages.map(String)).toContain(String(terminal._id));
      expect(
        await connection.connection.collection('chatpublicationrepairs').countDocuments(),
      ).toBe(0);

      const read = createStoredChatReader(native);
      const view = { json: jest.fn(), status: jest.fn().mockReturnThis() };
      const request = { user, params: { id: completion.id }, query: {} };
      await tenantStorage.run({ userId: user.id, tenantId: user.tenantId }, () =>
        read(request, view),
      );
      expect(view.json).toHaveBeenCalledWith(completion);
      const stranger = { ...user, id: 'other-owner' };
      await tenantStorage.run({ userId: stranger.id, tenantId: stranger.tenantId }, () =>
        read({ ...request, user: stranger }, view),
      );
      expect(view.status).toHaveBeenCalledWith(404);
    } finally {
      db.reserveChatPublication.mockReset();
      db.renewChatPublication.mockReset();
      db.acknowledgeChatPublication.mockReset();
      db.reconcileChatPublication.mockReset();
      db.saveConvo.mockReset().mockImplementation(async (_context, fields) => fields);
      db.saveMessage.mockReset().mockImplementation(async (_context, fields) => fields);
      await connection.disconnect();
      await mongo.stop();
    }
  });
  it.each([
    ['chat.completions', false],
    ['chat.completions', true],
    ['responses', false],
    ['responses', true],
  ])('matches the normal HTTP handler for %s with stream=%s', async (protocol, stream) => {
    const express = require('express');
    const request = require('supertest');
    const { host, envelope, frames, json } = makeFixture(protocol, stream, false);
    const observed = [];
    const traceCallback = { name: 'portable-trace', handleLLMStart: jest.fn() };
    const usageRecorded = jest.fn();
    host.lifecycle = {
      onEnrolled: (execution) => observed.push(['enrolled', execution.runId]),
      trace: { context: { spec: 'portable-profile' }, callbacks: [traceCallback] },
      onUsageRecorded: usageRecorded,
      onProviderStarted: (execution, receipt) => {
        expect(receipt).toMatchObject({
          runId: execution.runId,
          createdAt: execution.createdAt,
          providerExecutionId: expect.any(String),
        });
        observed.push(['started', execution.runId]);
      },
      afterSettle: (execution) => observed.push(['settled', execution.runId]),
    };
    await executeRemoteAgent(envelope, host);
    expect(createRun.mock.calls[0][0]).toMatchObject({
      traceContext: { spec: 'portable-profile', endpoint: 'agents' },
      modelCallbacks: expect.arrayContaining([traceCallback]),
    });
    expect(usageRecorded).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: observed[0][1],
        userId: user.id,
        input_tokens: 3,
        output_tokens: 4,
      }),
    );
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.user = user;
      req.config = config;
      next();
    });
    const path = protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions';
    app.post(
      path,
      protocol === 'responses'
        ? require('../responses').createResponse
        : require('../openai').OpenAIChatCompletionController,
    );
    const reply = await request(app)
      .post(path)
      .send(envelope.payload)
      .timeout({ response: 6000, deadline: 12000 });
    if (reply.status !== 200)
      throw Error('Mounted protocol returned ' + reply.status + ' ' + reply.text);
    expect(observed.map(([event]) => event)).toEqual(['enrolled', 'started', 'settled']);
    expect(new Set(observed.map(([, id]) => id)).size).toBe(1);
    if (stream) {
      const sequence = (wire) =>
        wire
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => {
            const data = line.slice(5).trim();
            if (data === '[DONE]') return data;
            const frame = JSON.parse(data);
            return (
              frame.type ?? {
                delta: frame.choices[0]?.delta,
                finish: frame.choices[0]?.finish_reason,
              }
            );
          });
      expect(sequence(reply.text)).toEqual(sequence(frames.join('')));
    } else {
      const stable = (value) =>
        protocol === 'responses'
          ? {
              model: value.model,
              status: value.status,
              usage: value.usage,
              text: value.output.flatMap((item) => (item.content ?? []).map((block) => block.text)),
            }
          : { model: value.model, choices: value.choices, usage: value.usage };
      expect(stable(reply.body)).toEqual(stable(json.mock.calls[0][0]));
    }
  });
  it.each(['chat.completions', 'responses'])(
    'executes only the enrolled tool through the %s graph',
    async (protocol) => {
      const fixture = await createDelegatedToolFixture(user, agent);
      const { host, envelope } = makeFixture(protocol, false, false, fixture);
      const name = fixture.names[0];
      mockToolCalls = [{ id: 'tc_query', name, args: {}, type: 'tool_call' }];
      db.getAgent.mockResolvedValue({ ...agent, tools: fixture.names });

      await executeRemoteAgent(envelope, host);
      expect(fixture.advertised).toEqual([name]);
      expect(fixture.called.mock.calls).toEqual([['query']]);
      expect(
        (await host.services.loadToolsForExecution({ agent, toolNames: [fixture.names[1]] }))
          .loadedTools,
      ).toEqual([]);
    },
  );
  it.each(['chat.completions', 'responses'])(
    'accepts only owner-scoped stored files for %s',
    async (protocol) => {
      const doc = {
        file_id: 'file_owned',
        source: 'local',
        filepath: 'owner/notes.txt',
        filename: 'notes.txt',
        type: 'text/plain',
        bytes: 5,
      };
      const metadata = new Map([
        [doc.file_id, { user: user.id, tenantId: user.tenantId, file: doc }],
        [
          'file_other',
          {
            user: 'another-owner',
            tenantId: user.tenantId,
            file: { ...doc, file_id: 'file_other' },
          },
        ],
        [
          'file_other_tenant',
          {
            user: user.id,
            tenantId: 'another-tenant',
            file: { ...doc, file_id: 'file_other_tenant' },
          },
        ],
      ]);
      db.getFiles.mockImplementation(async (query) => {
        if (!query.file_id?.$in) return [];
        return query.file_id.$in.flatMap((id) => {
          const row = metadata.get(id);
          return row && row.user === query.user && row.tenantId === query.$and?.[0]?.tenantId
            ? [row.file]
            : [];
        });
      });
      for (const id of ['file_other', 'file_other_tenant', doc.file_id]) {
        const { host, envelope, openFile } = makeFixture(protocol, false, false);
        const file =
          protocol === 'responses'
            ? { type: 'input_file', file_id: id }
            : { type: 'file', file: { file_id: id } };
        const payload = {
          ...envelope.payload,
          [protocol === 'responses' ? 'input' : 'messages']: [{ role: 'user', content: [file] }],
        };
        const work = executeRemoteAgent({ ...envelope, payload }, host);
        if (id !== doc.file_id) {
          await expect(work).rejects.toThrow(/File not found/);
          expect(openFile).not.toHaveBeenCalled();
          expect(createRun).not.toHaveBeenCalled();
          continue;
        }
        await work;
        expect(openFile).toHaveBeenCalledTimes(1);
        expect(openFile.mock.calls[0].slice(0, 2)).toEqual(['local', doc.filepath]);
        const run = await createRun.mock.results[0].value;
        expect(JSON.stringify(run.processStream.mock.calls[0][0].messages)).toContain('d29ya3M=');
      }
    },
  );
  it.each([
    ['chat.completions', false],
    ['chat.completions', true],
    ['responses', false],
    ['responses', true],
  ])(
    'runs %s with stream=%s through the production protocol and provider graph',
    async (protocol, stream) => {
      const { host, envelope, frames, json } = makeFixture(
        protocol,
        stream,
        protocol === 'responses',
      );
      await executeRemoteAgent(envelope, host);
      expect(createRun).toHaveBeenCalledTimes(1);
      expect(host.services.prepareGrant).toHaveBeenCalledTimes(1);
      const [{ runId, tenantId, user: sdkUser }] = createRun.mock.calls[0];
      expect(tenantId).toBe(user.tenantId);
      expect(sdkUser.id).toBe(user.id);
      if (stream) {
        expect(host.output.beginStream).toHaveBeenCalledTimes(1);
        expect(frames.join('')).toContain(
          protocol === 'responses' ? 'response.completed' : '[DONE]',
        );
      } else {
        expect(JSON.stringify(json.mock.calls[0][0])).toContain('Portable model response');
      }
      if (protocol === 'responses') expect(db.saveMessage).toHaveBeenCalled();
      expect(await GenerationJobManager.getJob(runId)).toMatchObject({ status: 'complete' });
    },
  );
  describe('local dispatch contract with durable receipts', () => {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    const { MongoClient } = require('mongodb');
    const { createLocalAgentRunTransport, mintAgentDispatchIdentity } = require('@librechat/api');
    const { createAgentDispatchReceipts } = require('@librechat/data-schemas');
    const { dispatchRemoteAgent } = require('../remoteExecution');
    let mongo;
    let client;
    let collection;
    let receipts;
    let transport;
    const limits = {
      deployment: 'local',
      maxRunMs: 30000,
      maxConcurrentRuns: 4,
      maxBodyBytes: 65536,
      maxBufferedBytes: 65536,
      writeStallMs: 1500,
      authorityReady: async () => true,
    };
    const principal = { userId: user.id, role: user.role, tenantId: user.tenantId };
    function destination(options = {}) {
      const parts = [];
      const sink = new Writable({
        write(chunk, enc, done) {
          parts.push(Buffer.from(chunk));
          done();
        },
        ...options,
      });
      return { sink, parts };
    }
    function issue(protocol = 'chat.completions', stream = false) {
      const fixture = makeFixture(protocol, stream, false);
      const ticket = mintAgentDispatchIdentity(protocol, Date.now() + 15000);
      const dispatch = transport.bind(fixture.envelope, principal, ticket);
      return { ...fixture, ticket, dispatch };
    }
    beforeAll(async () => {
      mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
      client = await MongoClient.connect(mongo.getUri());
      collection = client.db('local_dispatch').collection('agentDispatchReceipts');
      receipts = createAgentDispatchReceipts(client.db('local_dispatch'));
    });
    afterAll(async () => {
      await client?.close();
      await mongo?.stop();
    });
    beforeEach(() => {
      transport = createLocalAgentRunTransport({ ...limits, receipts });
    });

    it.each([
      ['chat.completions', false],
      ['chat.completions', true],
      ['responses', false],
      ['responses', true],
    ])(
      'preserves rendered %s bytes, correlates usage and rejects a repeat (stream=%s)',
      async (protocol, stream) => {
        const { host, envelope, ticket, dispatch } = issue(protocol, stream);
        expect(await transport.ready()).toBe(true);
        const { sink, parts } = destination();
        const rendered = [];
        const trace = { name: 'dispatch-trace', handleLLMStart: jest.fn() };
        const usage = jest.fn();
        host.lifecycle = { onUsageRecorded: usage, trace: { callbacks: [trace] } };
        const makeHost = jest.fn(async (ctx) => {
          expect(ctx.correlation).toEqual({
            traceId: ticket.traceId,
            requestId: envelope.requestId,
            runId: ticket.runId,
          });
          // Observe the bytes supplied by the actual controller, immediately before the transport.
          const write = ctx.writer.write.bind(ctx.writer);
          ctx.writer.write = (bytes) => {
            rendered.push(Buffer.from(bytes));
            return write(bytes);
          };
          return host;
        });
        const result = await dispatchRemoteAgent(dispatch, sink, makeHost);
        expect(result).toMatchObject({
          executed: true,
          receipt: { phase: 'terminal', outcome: 'complete', attempt: { runId: ticket.runId } },
        });
        const wire = Buffer.concat(parts);
        expect(wire).toEqual(Buffer.concat(rendered));
        if (stream) expect(wire.toString()).toContain('data: ');
        else expect(JSON.parse(wire.toString()).id).toBe(ticket.runId);
        expect(usage).toHaveBeenCalledTimes(1);
        expect(usage).toHaveBeenCalledWith(
          expect.objectContaining({ runId: ticket.runId, input_tokens: 3, output_tokens: 4 }),
        );
        expect(createRun.mock.calls[0][0].modelCallbacks).toContain(trace);
        const charges = db.bulkInsertTransactions.mock.calls.length;
        expect(charges).toBeGreaterThan(0);
        // Rebuild the adapter with the same durable collection to model a process restart.
        const recovered = createLocalAgentRunTransport({ ...limits, receipts }).bind(
          envelope,
          principal,
          ticket,
        );
        expect(await dispatchRemoteAgent(recovered, destination().sink, makeHost)).toEqual({
          executed: false,
          receipt: result.receipt,
        });
        expect(makeHost).toHaveBeenCalledTimes(1);
        expect(db.bulkInsertTransactions).toHaveBeenCalledTimes(charges);
        const row = await collection.findOne({ _id: ticket.runId });
        expect(Object.keys(row).sort()).toEqual(['_id', 'binding', 'expiresAt', 'receipt']);
        const stored = JSON.stringify(row);
        for (const value of [
          ticket.nonce,
          user.id,
          user.tenantId,
          'Portable model response',
          'Hello',
        ])
          expect(stored).not.toContain(value);
      },
    );

    it.each(['id', 'tenantId', 'role'])(
      'refuses a changed host %s before execution',
      async (field) => {
        const { dispatch, host } = issue();
        const release = jest.fn();
        const services = {
          ...host.services,
          user: { ...host.services.user, [field]: 'changed' },
          release,
        };
        await expect(
          dispatchRemoteAgent(dispatch, destination().sink, async () => ({ ...host, services })),
        ).rejects.toMatchObject({
          code: 'execution_host_unavailable',
          responseStarted: false,
        });
        expect(release).toHaveBeenCalledTimes(1);
        expect(await dispatch.receipt()).toEqual({ phase: 'rejected' });
        expect(createRun).not.toHaveBeenCalled();
      },
    );

    it('fences a client disconnect while the authority check is pending', async () => {
      const { promise, resolve } = Promise.withResolvers();
      const local = createLocalAgentRunTransport({
        ...limits,
        receipts,
        authorityReady: () => promise,
      });
      const { envelope, ticket } = issue();
      const dispatch = local.bind(envelope, principal, ticket);
      const host = jest.fn();
      const { sink } = destination();
      const run = dispatchRemoteAgent(dispatch, sink, host);
      sink.destroy();
      try {
        await expect(run).rejects.toMatchObject({
          code: 'execution_host_unavailable',
          responseStarted: false,
        });
      } finally {
        resolve(true);
        await local.shutdown(2000, 50);
      }
      expect(await dispatch.receipt()).toEqual({ phase: 'rejected' });
      expect(host).not.toHaveBeenCalled();
      expect(createRun).not.toHaveBeenCalled();
    });

    it('isolates dispatch control by principal, deployment, payload and nonce', async () => {
      const { dispatch, ticket, envelope } = issue();
      expect(() => transport.bind(envelope, { ...principal, tenantId: 'foreign' }, ticket)).toThrow(
        'identity mismatch',
      );
      expect(await dispatch.cancel()).toEqual({ phase: 'rejected' });
      const alienNonce = { ...ticket, nonce: 'a'.repeat(64) };
      const altered = { ...envelope, payload: { ...envelope.payload, model: 'other' } };
      const wrongDeployment = createLocalAgentRunTransport({
        ...limits,
        deployment: 'other',
        receipts,
      });
      for (const foreign of [
        transport.bind(envelope, principal, alienNonce),
        transport.bind(altered, principal, ticket),
        wrongDeployment.bind(envelope, principal, ticket),
      ]) {
        expect(await foreign.receipt()).toBeUndefined();
        expect(await foreign.cancel()).toBeUndefined();
        const fn = jest.fn();
        expect(await foreign.run(destination().sink, fn)).toEqual({
          executed: false,
          receipt: undefined,
        });
        expect(fn).not.toHaveBeenCalled();
      }
    });

    it('refuses before start on early cancel, lost authority, deadline and drain', async () => {
      const a = issue();
      expect(await a.dispatch.cancel()).toMatchObject({ phase: 'rejected' });
      const fn = jest.fn();
      expect(await a.dispatch.run(destination().sink, fn)).toMatchObject({
        executed: false,
        receipt: { phase: 'rejected' },
      });
      const b = issue();
      const down = createLocalAgentRunTransport({
        ...limits,
        receipts,
        authorityReady: async () => false,
      });
      expect(await down.ready()).toBe(false);
      expect(
        await down.bind(b.envelope, principal, b.ticket).run(destination().sink, fn),
      ).toMatchObject({ executed: false, receipt: { phase: 'rejected' } });
      const c = issue();
      const expired = transport.bind(c.envelope, principal, {
        ...c.ticket,
        deadline: Date.now() - 100,
      });
      expect(await expired.run(destination().sink, fn)).toMatchObject({
        executed: false,
      });
      transport.drain();
      const d = issue();
      expect(await d.dispatch.run(destination().sink, fn)).toMatchObject({
        executed: false,
        receipt: { phase: 'rejected' },
      });
      expect(fn).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'maps a host crash with public output committed=%s',
      async (committed) => {
        const { host, dispatch } = issue('chat.completions', committed);
        const { sink, parts } = destination();
        let reached;
        const factory = async (context) => {
          if (!committed) throw new Error('private factory failure');
          const write = context.writer.write.bind(context.writer);
          context.writer.write = () => {
            reached = true;
            write('data: {"partial":');
            throw new Error('private renderer failure');
          };
          return host;
        };
        await expect(dispatchRemoteAgent(dispatch, sink, factory)).rejects.toMatchObject({
          name: 'AgentTransportFailure',
          code: 'execution_host_unavailable',
          status: 502,
          responseStarted: committed,
        });
        const wire = Buffer.concat(parts).toString();
        if (committed) {
          expect(reached).toBe(true);
          expect(wire).toBe('data: {"partial":');
          expect(sink.destroyed).toBe(true);
        } else {
          expect(wire).toBe('');
          expect(sink.destroyed).toBe(false);
          sink.end('{"error":"execution_host_unavailable"}');
          expect(Buffer.concat(parts).toString()).toContain('execution_host_unavailable');
          expect(await dispatch.receipt()).toEqual({ phase: 'rejected' });
        }
        expect(wire).not.toContain('private');
        const repeat = jest.fn();
        expect((await dispatch.run(destination().sink, repeat)).executed).toBe(false);
        expect(repeat).not.toHaveBeenCalled();
      },
    );

    it.each(['admitted', 'started'])(
      'retains the %s fence across abrupt host death',
      async (phase) => {
        const { fork } = require('node:child_process');
        const { once } = require('node:events');
        const { envelope, ticket, dispatch } = issue();
        const child = fork(require.resolve('./fixtures/dispatchCrash'), {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        const exited = once(child, 'exit');
        let timer;
        try {
          const message = once(child, 'message');
          child.send({ uri: mongo.getUri(), envelope, ticket, limits, principal, phase });
          const reached = await Promise.race([
            message.then(([m]) => m),
            exited.then(() => ({ error: 'Host exited before fence' })),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve({ error: 'Host did not reach fence' }), 10000);
            }),
          ]);
          expect(reached).toEqual({ phase });
          child.kill('SIGKILL');
          expect((await exited)[1]).toBe('SIGKILL');
          expect(await dispatch.receipt()).toMatchObject({ phase });
          const createHost = jest.fn();
          expect(await dispatchRemoteAgent(dispatch, destination().sink, createHost)).toMatchObject(
            {
              executed: false,
              receipt: { phase },
            },
          );
          expect(createHost).not.toHaveBeenCalled();
          expect(db.bulkInsertTransactions).not.toHaveBeenCalled();
          if (phase === 'admitted') {
            expect(await dispatch.cancel()).toEqual({ phase: 'rejected' });
          } else {
            expect(await dispatch.cancel()).toBeUndefined();
            expect(await dispatch.receipt()).toMatchObject({ phase: 'started' });
          }
        } finally {
          clearTimeout(timer);
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          await exited;
        }
      },
      20000,
    );

    it.each([1, 3])(
      'keeps the original dispatch eligible when the same run overlaps with capacity %s',
      async (maxConcurrentRuns) => {
        let reached, release;
        const entered = new Promise((resolve) => {
          reached = resolve;
        });
        const hold = new Promise((resolve) => {
          release = resolve;
        });
        const insert = jest.fn((...args) => receipts.insert(...args));
        const read = jest.fn((...args) => receipts.read(...args));
        const local = createLocalAgentRunTransport({
          ...limits,
          maxConcurrentRuns,
          receipts: { ...receipts, insert, read },
          authorityReady: async () => {
            reached();
            await hold;
            return true;
          },
        });
        const { envelope, ticket, host } = issue();
        const original = local.bind(envelope, principal, ticket);
        const start = jest.fn(async () => host);
        const first = dispatchRemoteAgent(original, destination().sink, start);
        await entered;
        try {
          const duplicate = local.bind(envelope, principal, { ...ticket });
          const foreign = local.bind(envelope, principal, { ...ticket, nonce: '0'.repeat(64) });
          expect(await dispatchRemoteAgent(duplicate, destination().sink, start)).toEqual({
            executed: false,
            pending: true,
          });
          expect(await dispatchRemoteAgent(foreign, destination().sink, start)).toEqual({
            executed: false,
          });
          expect(await foreign.cancel()).toBeUndefined();
          expect(start).not.toHaveBeenCalled();
          expect(insert).not.toHaveBeenCalled();
          expect(read).not.toHaveBeenCalled();
        } finally {
          release();
        }
        const { receipt } = await first;
        expect(receipt).toMatchObject({ phase: 'terminal', outcome: 'complete' });
        expect(start).toHaveBeenCalledTimes(1);
        expect(createRun).toHaveBeenCalledTimes(1);
        expect(
          await local.bind(envelope, principal, { ...ticket, nonce: '0'.repeat(64) }).receipt(),
        ).toBeUndefined();
        expect(await dispatchRemoteAgent(original, destination().sink, start)).toEqual({
          executed: false,
          receipt,
        });
        expect(start).toHaveBeenCalledTimes(1);
      },
    );

    it('lets the authenticated owner cancel a dispatch still waiting for authority', async () => {
      let reached, release;
      const entered = new Promise((resolve) => {
        reached = resolve;
      });
      const hold = new Promise((resolve) => {
        release = resolve;
      });
      const local = createLocalAgentRunTransport({
        ...limits,
        receipts,
        authorityReady: async () => {
          reached();
          await hold;
          return true;
        },
      });
      const { envelope, ticket } = issue();
      const dispatch = local.bind(envelope, principal, ticket);
      const host = jest.fn();
      const running = dispatchRemoteAgent(dispatch, destination().sink, host);
      await entered;
      try {
        expect(await dispatch.cancel()).toEqual({ phase: 'rejected' });
      } finally {
        release();
      }
      expect(await running).toEqual({ executed: false, receipt: { phase: 'rejected' } });
      expect(host).not.toHaveBeenCalled();
    });

    it('bounds distinct overflow I/O and counts an unresolved refusal through shutdown', async () => {
      let reached, release;
      const entered = new Promise((resolve) => {
        reached = resolve;
      });
      const hold = new Promise((resolve) => {
        release = resolve;
      });
      const insert = jest.fn(async (...args) => {
        const inserted = await receipts.insert(...args);
        reached();
        await hold;
        return inserted;
      });
      const read = jest.fn((...args) => receipts.read(...args));
      const local = createLocalAgentRunTransport({
        ...limits,
        maxConcurrentRuns: 1,
        receipts: { ...receipts, insert, read },
      });
      local.drain();
      const first = issue();
      const start = jest.fn();
      const pending = local
        .bind(first.envelope, principal, first.ticket)
        .run(destination().sink, start)
        .catch((e) => e);
      await entered;
      try {
        const overflow = Array.from({ length: 12 }, () => {
          const other = issue();
          return local.bind(other.envelope, principal, other.ticket).run(destination().sink, start);
        });
        for (const result of await Promise.all(overflow))
          expect(result).toEqual({ executed: false });
        expect(insert).toHaveBeenCalledTimes(1);
        expect(read).not.toHaveBeenCalled();
        expect(local.inFlight).toBe(1);
        expect(await local.shutdown(1, 5)).toBe(1);
        expect(await pending).toMatchObject({ code: 'execution_host_unavailable' });
      } finally {
        release();
      }
      expect(await local.shutdown(2000, 50)).toBe(0);
      expect(await local.bind(first.envelope, principal, first.ticket).receipt()).toEqual({
        phase: 'rejected',
      });
      const late = issue();
      expect(
        await local.bind(late.envelope, principal, late.ticket).run(destination().sink, start),
      ).toEqual({ executed: false });
      expect(insert).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
    });

    it.each(['authority', 'insert'])(
      'bounds stalled %s admission and never starts late work',
      async (stage) => {
        const { envelope, ticket } = issue();
        let reached, release;
        const entered = new Promise((resolve) => {
          reached = resolve;
        });
        const hold = new Promise((resolve) => {
          release = resolve;
        });
        const slow = createLocalAgentRunTransport({
          ...limits,
          authorityReady:
            stage === 'authority'
              ? async () => {
                  reached();
                  await hold;
                  return true;
                }
              : limits.authorityReady,
          receipts:
            stage === 'insert'
              ? {
                  ...receipts,
                  async insert(key, phase) {
                    const won = await receipts.insert(key, phase);
                    reached();
                    await hold;
                    return won;
                  },
                }
              : receipts,
        });
        ticket.deadline = Date.now() + 350;
        const dispatch = slow.bind(envelope, principal, ticket);
        const host = jest.fn();
        const running = dispatchRemoteAgent(dispatch, destination().sink, host).catch(
          (error) => error,
        );
        await entered;
        try {
          expect(slow.inFlight).toBe(1);
          if (stage === 'insert') {
            expect(await dispatch.receipt()).toEqual({ phase: 'admitted' });
            expect(await slow.shutdown(5, 20)).toBe(1);
            expect(await running).toMatchObject({
              code: 'execution_host_unavailable',
              responseStarted: false,
            });
            expect(await dispatch.receipt()).toEqual({ phase: 'admitted' });
          } else {
            expect(await running).toMatchObject({
              code: 'execution_deadline',
              responseStarted: false,
            });
            expect(await dispatch.receipt()).toBeUndefined();
          }
          expect(slow.inFlight).toBe(1);
          expect(host).not.toHaveBeenCalled();
        } finally {
          release();
        }
        expect(await slow.shutdown(2000, 50)).toBe(0);
        expect(await dispatch.receipt()).toEqual({ phase: 'rejected' });
        expect(host).not.toHaveBeenCalled();
      },
    );

    it('reports unready dependencies without exposing their diagnostic text', async () => {
      const failure = async () => {
        throw Error('sensitive backend failure');
      };
      const failedAuthority = createLocalAgentRunTransport({
        ...limits,
        receipts,
        authorityReady: failure,
      });
      const failedStore = createLocalAgentRunTransport({
        ...limits,
        receipts: { ...receipts, ready: failure },
      });
      expect(await failedAuthority.ready()).toBe(false);
      expect(await failedStore.ready()).toBe(false);
      const { envelope, ticket } = issue();
      const fn = jest.fn();
      expect(
        await failedAuthority.bind(envelope, principal, ticket).run(destination().sink, fn),
      ).toEqual({ executed: false, receipt: { phase: 'rejected' } });
      expect(fn).not.toHaveBeenCalled();
    });

    it('leaves a lost start acknowledgement ambiguous and prevents provider replay', async () => {
      const { host, envelope, ticket } = issue();
      const failing = createLocalAgentRunTransport({
        ...limits,
        receipts: {
          ...receipts,
          async advance(key, from, to) {
            const outcome = await receipts.advance(key, from, to);
            if (to.phase === 'started') throw Error('simulated lost receipt acknowledgement');
            return outcome;
          },
        },
      });
      const dispatch = failing.bind(envelope, principal, ticket);
      await expect(
        dispatchRemoteAgent(dispatch, destination().sink, async () => host),
      ).rejects.toThrow();
      expect(await dispatch.receipt()).toMatchObject({ phase: 'started' });
      expect(createRun).not.toHaveBeenCalled();
      const retry = jest.fn();
      expect(await dispatch.run(destination().sink, retry)).toMatchObject({
        executed: false,
        receipt: { phase: 'started' },
      });
      expect(retry).not.toHaveBeenCalled();
    });

    it('cancels only the exact started attempt and retains ownership until cleanup', async () => {
      const { host, dispatch } = issue();
      let started, release;
      const atStart = new Promise((r) => {
        started = r;
      });
      const hold = new Promise((r) => {
        release = r;
      });
      host.lifecycle = {
        onProviderStarted: async (execution, attempt) => {
          started({ execution, attempt });
          await hold;
        },
      };
      const running = dispatchRemoteAgent(dispatch, destination().sink, async () => host).then(
        () => undefined,
        (e) => e,
      );
      const { execution, attempt } = await atStart;
      expect(await dispatch.cancel({ ...attempt, providerExecutionId: 'foreign' })).toBeUndefined();
      expect(execution.signal.aborted).toBe(false);
      transport.drain();
      expect(await transport.ready()).toBe(false);
      expect(transport.inFlight).toBe(1);
      expect(await dispatch.cancel(attempt)).toMatchObject({ phase: 'started', attempt });
      expect(execution.signal.aborted).toBe(true);
      expect(await dispatch.receipt()).toMatchObject({ phase: 'started' });
      release();
      await running;
      expect(await transport.shutdown(3000, 50)).toBe(0);
      expect(transport.inFlight).toBe(0);
      const job = await GenerationJobManager.getJob(attempt.runId);
      expect(job.status).toBe('aborted');
      expect(await dispatch.receipt()).toMatchObject({ phase: 'terminal', outcome: job.status });
      expect(await dispatch.cancel(attempt)).toMatchObject({ phase: 'terminal', attempt });
    });
    it.each(['abort', 'deadline', 'shutdown'])(
      'bounds %s while the admitted execution is still settling',
      async (cause) => {
        const { host, envelope, ticket } = issue();
        if (cause === 'deadline') ticket.deadline = Date.now() + 500;
        const dispatch = transport.bind(envelope, principal, ticket);
        let notify, release;
        const started = new Promise((r) => {
          notify = r;
        });
        const hold = new Promise((r) => {
          release = r;
        });
        host.lifecycle = {
          async onProviderStarted(execution) {
            notify(execution);
            await hold;
          },
        };
        const abort = new AbortController();
        const running = dispatchRemoteAgent(
          dispatch,
          destination().sink,
          async () => host,
          abort.signal,
        ).then(
          () => undefined,
          (error) => error,
        );
        const execution = await started;
        const cancelled = new Promise((resolve) =>
          execution.signal.addEventListener('abort', resolve, { once: true }),
        );
        if (cause === 'abort') abort.abort();
        if (cause === 'shutdown') expect(await transport.shutdown(1, 20)).toBe(1);
        await cancelled;
        expect(transport.inFlight).toBe(1);
        expect((await dispatch.receipt()).phase).toBe('started');
        release();
        await running;
        expect(await transport.shutdown(3000, 50)).toBe(0);
        expect(transport.inFlight).toBe(0);
        expect(createRun).not.toHaveBeenCalled();
        expect((await dispatch.receipt()).phase).toBe('terminal');
      },
    );

    it('rehydrates the admitted key grant and propagates trace context without recording secrets', async () => {
      const otel = require('@opentelemetry/api');
      const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
      const {
        BasicTracerProvider,
        InMemorySpanExporter,
        SimpleSpanProcessor,
      } = require('@opentelemetry/sdk-trace-base');
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      const manager = new AsyncLocalStorageContextManager().enable();
      otel.context.setGlobalContextManager(manager);
      otel.trace.setGlobalTracerProvider(provider);
      try {
        const granted = await createDelegatedToolFixture(user, agent);
        const { host, envelope } = makeFixture('chat.completions', false, false, granted);
        const parent = provider.getTracer('ingress').startSpan('ingress');
        const ticket = mintAgentDispatchIdentity(
          envelope.protocol,
          Date.now() + 15000,
          parent.spanContext(),
        );
        const dispatch = transport.bind(envelope, principal, ticket);
        const { names } = granted;
        mockToolCalls = [{ id: 'tc_query', name: names[0], args: {}, type: 'tool_call' }];
        db.getAgent.mockResolvedValue({ ...agent, tools: names });
        const usageSpans = [];
        host.lifecycle = {
          onUsageRecorded: ({ runId }) => {
            usageSpans.push({ runId, trace: otel.trace.getActiveSpan()?.spanContext().traceId });
          },
        };
        await dispatchRemoteAgent(dispatch, destination().sink, async () => host);
        parent.end();
        expect(granted.called.mock.calls).toEqual([['query']]);
        expect(granted.advertised).toEqual([names[0]]);
        expect(usageSpans).toContainEqual({
          runId: ticket.runId,
          trace: parent.spanContext().traceId,
        });
        const child = exporter.getFinishedSpans().find((s) => s.name === 'agent.dispatch');
        expect(child.parentSpanContext.spanId).toBe(parent.spanContext().spanId);
        expect(child.attributes).toEqual({
          'agent.run.id': ticket.runId,
          'agent.request.id': envelope.requestId,
        });
        expect(child.events.map((event) => event.name)).toEqual(
          expect.arrayContaining([
            'execution.admitted',
            'execution.started',
            'output.committed',
            'execution.settled',
          ]),
        );
        const receipt = await collection.findOne({ _id: ticket.runId });
        const captured = JSON.stringify([receipt, child.attributes, envelope]);
        expect(captured).not.toContain(ticket.nonce);
        expect(captured).not.toContain(granted.keyId.toString());
      } finally {
        otel.context.disable();
        otel.trace.disable();
        manager.disable();
        await provider.shutdown();
      }
    });
  });
});
