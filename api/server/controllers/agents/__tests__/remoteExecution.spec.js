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
      : { model: agent.id, messages: [{ role: 'user', content: 'Hello' }], stream };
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
});
