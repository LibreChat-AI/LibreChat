import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  createResponseStorage,
  tenantStorage,
  runAsSystem,
  getTenantId,
} from '@librechat/data-schemas';
import type { ResponseStorage } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { ServerRequest } from '~/types/http';
import {
  createBackgroundResponseWorkerAuth,
  holdResponseWorkerGrantContext,
  mintBackgroundResponseWorkerToken,
  mintResponseResumeWorkerToken,
  getBackgroundResponseWorkerRecord,
  RESPONSE_WORKER_TOKEN_EXPIRED,
} from './worker';
import { createBackgroundResponseEnvelope, createResponseResumeEnvelope } from './queue';
import { prepareRemoteResponseFileMessages } from '../remote/documents';
import { prepareStoredResponseFileTurn } from '../remote/fileReplay';
import { createBackgroundResponseTransport } from './transport';
import { projectCanonicalResponseTurn } from './turnProjection';
import { buildPendingBackgroundResponse } from './background';
import { createStoredToolContinuation } from './continuation';
import { sealBackgroundFileRequest } from './fileRequest';
import { getMCPRequestContext } from '~/mcp/request';
import { convertInputToMessages } from './service';

const secret = 'worker-test-secret';
const userId = new mongoose.Types.ObjectId().toString();
const responseId = 'resp_worker';
let mongo: MongoMemoryReplSet;
let storage: ResponseStorage;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  storage = createResponseStorage(mongoose);
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.StoredResponse.deleteMany({});
    await mongoose.models.ResponseScope.deleteMany({});
    await mongoose.models.User.deleteMany({});
  });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function fixture(
  tenantId?: string,
  input: unknown = 'Saved input',
  previous_response_id?: string,
  sealed = false,
) {
  const owner = { userId, tenantId };
  return tenantStorage.run(owner, async () => {
    await mongoose.models.User.create({
      _id: userId,
      tenantId,
      email: 'worker@example.com',
      provider: 'local',
    });
    const payload = { model: 'agent', input, background: true, previous_response_id };
    const serialized = JSON.stringify(payload);
    const saved = await storage.reserve({
      ...owner,
      responseId,
      agentId: 'agent',
      sourceKeyId: 'original-key',
      requestKey: 'request',
      fingerprint: 'fingerprint',
      conversationId: 'conversation',
      parentMessageId: previous_response_id ?? 'root',
      requestJSON: sealed
        ? sealBackgroundFileRequest(
            payload as Parameters<typeof sealBackgroundFileRequest>[0],
            serialized,
            { ...owner, responseId, conversationId: 'conversation', agentId: 'agent' },
          )
        : serialized,
    });
    if (!saved.ok) throw new Error('Fixture reservation failed');
    return saved.record;
  });
}

it.each([1, 2] as const)('recovers a v%s turn receipt with role-only input', async (version) => {
  const record = await fixture('owner', [
    { role: 'user', content: 'Role only' },
    { type: 'message', role: 'user', content: 'Typed' },
  ]);
  const layouts =
    version === 1
      ? [{ index: 0, messageId: 'typed', parentMessageId: 'root' }]
      : [
          { index: 0, messageId: 'role-only', parentMessageId: 'root' },
          { index: 1, messageId: 'typed', parentMessageId: 'role-only' },
        ];
  const projected = projectCanonicalResponseTurn(record, {
    generationCreatedAt: 1,
    providerExecutionId: 'provider',
    status: 'completed',
    responseJSON: JSON.stringify({
      ...buildPendingBackgroundResponse(record),
      status: 'completed',
    }),
    turnJSON: JSON.stringify({
      version,
      context: { userId },
      conversation: { conversationId: record.conversationId, agent_id: record.agentId },
      inputs: layouts,
      parentMessageId: 'typed',
      trace: {},
    }),
  });
  expect(projected?.messages.slice(0, -1).map(({ text }) => text)).toEqual(
    version === 1 ? ['Typed'] : ['Role only', 'Typed'],
  );
});

it('recovers the exact sealed file envelope from a v3 terminal receipt through worker authentication', async () => {
  const key = process.env.CREDS_KEY;
  process.env.CREDS_KEY = '34'.repeat(32);
  try {
    const input = [
      {
        role: 'user' as const,
        content: [
          {
            type: 'input_file' as const,
            filename: 'r.txt',
            file_data: 'data:text/plain;base64,aGVsbG8=',
          },
        ],
      },
    ];
    const record = await fixture('owner', input, undefined, true);
    expect(record.requestJSON).not.toContain('aGVsbG8=');
    const { server } = app('owner', async (req, res) => {
      const admitted = getBackgroundResponseWorkerRecord(req);
      if (!admitted) throw new Error('Missing authenticated worker');
      const recipient = { provider: 'anthropic' };
      const host = {
        req: req as ServerRequest,
        principal: admitted,
        primaryConfig: recipient,
        recipients: [recipient],
        getFiles: methods.getFiles,
        getStrategyFunctions: jest.fn(),
      };
      const submitted = convertInputToMessages(req.body.input);
      const chain = [{ ...submitted[0], messageId: 'input', parentMessageId: 'root' }];
      const prepared = await prepareStoredResponseFileTurn({
        input: req.body.input,
        submitted,
        chain,
        history: [],
        store: true,
        conversationId: record.conversationId,
        host,
      });
      const response = buildPendingBackgroundResponse(record);
      const receipt = {
        generationCreatedAt: 1,
        providerExecutionId: 'p',
        status: 'completed' as const,
        responseJSON: JSON.stringify({ ...response, status: 'completed' }),
        turnJSON: JSON.stringify({
          version: 3,
          context: { userId },
          conversation: {
            conversationId: record.conversationId,
            agent_id: 'agent',
            endpoint: 'agents',
          },
          initialAgentId: 'agent',
          parentMessageId: 'input',
          inputs: [
            {
              index: 0,
              messageId: 'input',
              parentMessageId: 'root',
              responseFileReplay: prepared.messages[0].responseFileReplay,
            },
          ],
        }),
      };
      const projected = projectCanonicalResponseTurn(record, receipt);
      expect(projectCanonicalResponseTurn(record, receipt)).toEqual(projected);
      const row = projected!.messages[0];
      expect(row.responseFileReplay).toBe(prepared.messages[0].responseFileReplay);
      expect(JSON.stringify(row)).not.toContain('aGVsbG8=');
      const restored = await prepareStoredResponseFileTurn({
        input: 'again',
        submitted: convertInputToMessages('again'),
        history: [{ ...chain[0], responseFileReplay: row.responseFileReplay }],
        chain: [],
        store: false,
        conversationId: record.conversationId,
        host,
      });
      res.json({ content: restored.previousMessages[0].content });
    });
    const result = await request(server)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' });
    expect(result.status).toBe(200);
    expect(result.body.content[0].source.data).toBe('hello');
  } finally {
    if (key === undefined) delete process.env.CREDS_KEY;
    else process.env.CREDS_KEY = key;
  }
});

it('uses the stored admitted continuation without rereading the original parent', async () => {
  const input = [
    { type: 'function_call', call_id: 'call_lookup', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_lookup', output: 'ready' },
  ];
  const record = await fixture('owner', input, 'resp_original');
  const token = mintBackgroundResponseWorkerToken(record, secret);
  const getMessage = jest.fn();
  const hydrate = createStoredToolContinuation({ getMessage, logger: { error: jest.fn() } });
  const { server } = app('owner', (req, res) => hydrate(req, res, () => res.json(req.body)));
  const response = await request(server)
    .post('/')
    .set('x-lc-response-worker', '1')
    .auth(token, { type: 'bearer' })
    .expect(200);
  expect(response.body.input).toEqual(input);
  expect(getMessage).not.toHaveBeenCalled();
  const origin = { responseId: 'resp_original', callIds: ['call_lookup'] };
  const projected = projectCanonicalResponseTurn(record, {
    generationCreatedAt: 1,
    providerExecutionId: 'provider',
    status: 'completed',
    responseJSON: JSON.stringify({
      ...buildPendingBackgroundResponse(record),
      status: 'completed',
    }),
    turnJSON: JSON.stringify({
      version: 1,
      context: { userId },
      conversation: { conversationId: record.conversationId, agent_id: record.agentId },
      inputs: [
        {
          index: 0,
          messageId: 'result',
          parentMessageId: 'resp_original',
          clientToolOrigin: origin,
        },
      ],
      parentMessageId: 'result',
      trace: {},
    }),
  });
  expect(projected?.messages[0]).toMatchObject({
    isUserSubmitted: true,
    metadata: { responseClientToolOrigin: origin },
    content: [
      {
        tool_call: {
          id: 'call_lookup',
          output: 'ready',
          clientToolCall: true,
          runStepStatus: 'completed',
        },
      },
    ],
  });
});

it('projects mcpServerName from turn intent onto canonical background output and replayed inputs', async () => {
  const input = [
    {
      type: 'function_call',
      call_id: 'call_input',
      name: 'gitlab-get_mcp_server_version_mcp_bar',
      arguments: '{}',
    },
    { type: 'function_call_output', call_id: 'call_input', output: '16.0' },
  ];
  const record = await fixture('owner', input);
  const projected = projectCanonicalResponseTurn(record, {
    generationCreatedAt: 1,
    providerExecutionId: 'provider',
    status: 'completed',
    responseJSON: JSON.stringify({
      ...buildPendingBackgroundResponse(record),
      status: 'completed',
      output: [
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_output',
          name: 'gitlab-get_mcp_server_version_mcp_bar',
          arguments: '{}',
          status: 'completed',
        },
        {
          type: 'function_call_output',
          id: 'fco_1',
          call_id: 'call_output',
          output: '17.0',
          status: 'completed',
        },
      ],
    }),
    turnJSON: JSON.stringify({
      version: 1,
      context: { userId },
      conversation: { conversationId: record.conversationId, agent_id: record.agentId },
      inputs: [
        {
          index: 0,
          messageId: 'input_0',
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          mcpServerNames: { call_input: 'bar' },
        },
      ],
      parentMessageId: 'input_0',
      mcpServerNames: { call_output: 'Connector: Company' },
      trace: {},
    }),
  });

  expect(projected?.messages[0]).toMatchObject({
    content: [{ tool_call: { id: 'call_input', mcpServerName: 'bar' } }],
  });
  expect(projected?.messages[1]).toMatchObject({
    content: [{ tool_call: { id: 'call_output', mcpServerName: 'Connector__Company' } }],
  });

  expect(() =>
    projectCanonicalResponseTurn(record, {
      generationCreatedAt: 1,
      providerExecutionId: 'provider',
      status: 'completed',
      responseJSON: JSON.stringify({
        ...buildPendingBackgroundResponse(record),
        status: 'completed',
      }),
      turnJSON: JSON.stringify({
        version: 1,
        context: { userId },
        conversation: { conversationId: record.conversationId, agent_id: record.agentId },
        inputs: [
          {
            index: 0,
            messageId: 'input_0',
            parentMessageId: '00000000-0000-0000-0000-000000000000',
          },
        ],
        parentMessageId: 'input_0',
        mcpServerNames: { call_output: 42 },
        trace: {},
      }),
    }),
  ).toThrow('Response turn projection identity changed');
});

function app(contextTenant?: string, onWorker?: RequestHandler) {
  const server = express();
  const findUser = jest.fn((id: string) => methods.findUser({ _id: id }));
  const authorize = jest.fn().mockResolvedValue(true);
  const onError = jest.fn();
  server.use((req, res, next) => tenantStorage.run({ tenantId: contextTenant }, next));
  server.use(
    createBackgroundResponseWorkerAuth(
      { storage, signingSecret: () => secret, findUser, authorize, onError },
      (req, res) => {
        res.status(403).end();
      },
    ),
  );
  server.post(
    '/',
    onWorker ??
      ((req, res) => {
        const principal = (req as ServerRequest).user;
        if (!principal) throw new Error('Worker principal missing');
        res.json({
          tenant: getTenantId() ?? null,
          userTenant: principal.tenantId ?? null,
          userId: principal.id,
          body: req.body,
          admitted: getBackgroundResponseWorkerRecord(req)?.responseId,
        });
      }),
  );
  return { server, findUser, authorize, onError };
}

it.each(['owned', 'other user', 'other tenant', 'trashed'])(
  'loads an owned live file through worker authentication (%s)',
  async (ownership) => {
    const fileId = new mongoose.Types.ObjectId().toString();
    const input = [{ role: 'user', content: [{ type: 'input_file', file_id: fileId }] }];
    const saved = await fixture('a', input);
    await mongoose.models.File.collection.insertOne({
      file_id: fileId,
      user:
        ownership === 'other user'
          ? new mongoose.Types.ObjectId()
          : new mongoose.Types.ObjectId(userId),
      tenantId: ownership === 'other tenant' ? 'b' : 'a',
      trashedAt: ownership === 'trashed' ? new Date() : null,
      type: 'text/plain',
      source: 'local',
      filepath: 'notes.txt',
      filename: 'notes.txt',
      bytes: 5,
    });
    const getDownloadStream = jest.fn(async () => Readable.from(['works']));
    const { server } = app('a', async (req, res) => {
      const request = req as ServerRequest;
      const owner = getBackgroundResponseWorkerRecord(req);
      if (!owner) throw new Error('Missing worker admission');
      const config = { provider: 'anthropic', endpoint: 'anthropic' };
      const submitted = convertInputToMessages(req.body.input);
      try {
        const prompt = await prepareRemoteResponseFileMessages(req.body.input, submitted, {
          req: request,
          principal: owner,
          primaryConfig: config,
          recipients: [config],
          getFiles: methods.getFiles,
          getStrategyFunctions: () => ({ getDownloadStream }),
        });
        res.json({ prompt, submitted });
      } catch (error) {
        res.status((error as { status: number }).status).json({ error: (error as Error).message });
      }
    });
    const response = await request(server)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(saved, secret), { type: 'bearer' });
    if (ownership === 'owned') {
      expect(response.status).toBe(200);
      expect(response.body.prompt[0].content[0].source.data).toBe('works');
      expect(response.body.submitted[0].content[0]).toEqual({
        type: 'text',
        text: '[File: unknown]',
      });
      expect(getDownloadStream).toHaveBeenCalledTimes(1);
    } else {
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'File not found.' });
      expect(getDownloadStream).not.toHaveBeenCalled();
    }
  },
);

const legacy = [undefined, null, ''];
it.each(legacy.flatMap((stored) => legacy.map((user) => [stored, user])))(
  'admits legacy stored tenant %p and user tenant %p using canonical worker claims',
  async (stored, user) => {
    await fixture();
    await mongoose.models.StoredResponse.collection.updateOne(
      { responseId },
      stored === undefined ? { $unset: { tenantId: 1 } } : { $set: { tenantId: stored } },
    );
    await mongoose.models.User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      user === undefined ? { $unset: { tenantId: 1 } } : { $set: { tenantId: user } },
    );
    const record = await storage.read({ userId }, responseId);
    if (!record) throw new Error('Fixture disappeared');
    const token = mintBackgroundResponseWorkerToken(record, secret);
    expect(jwt.decode(token)).not.toHaveProperty('tenantId');
    const f = app();
    const result = await request(f.server)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(token, { type: 'bearer' })
      .send({ model: 'attacker', input: 'Replaced input' });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      tenant: null,
      userTenant: null,
      userId,
      admitted: responseId,
      body: { model: 'agent', input: 'Saved input', background: true },
    });
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.onError).not.toHaveBeenCalled();
    const persisted = await methods.findUser({ _id: userId });
    expect(persisted?.tenantId).toBe(user);
    expect(createBackgroundResponseEnvelope(record).principal.tenantId).toBeUndefined();
    const resumeRecord: Parameters<typeof mintResponseResumeWorkerToken>[0] = {
      ...record,
      generationCreatedAt: 123,
      resume: {
        intentId: 'intent',
        actionId: 'action',
        previousProviderExecutionId: 'previous',
        providerExecutionId: 'provider',
        fingerprint: 'fingerprint',
        resolutionJSON: '{}',
        state: 'reserved',
        reservedAt: 1,
      },
    };
    const resume = mintResponseResumeWorkerToken(resumeRecord, secret);
    expect(createResponseResumeEnvelope(resumeRecord).principal.tenantId).toBeUndefined();
    expect(jwt.decode(resume)).not.toHaveProperty('tenantId');
  },
);

it('preserves named partitions and rejects a different request tenant before database access', async () => {
  const record = await fixture('tenant-a');
  const token = mintBackgroundResponseWorkerToken(record, secret);
  const own = app('tenant-a');
  expect(
    (
      await request(own.server)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(token, { type: 'bearer' })
    ).status,
  ).toBe(200);
  const other = app('tenant-b');
  expect(
    (
      await request(other.server)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(token, { type: 'bearer' })
    ).status,
  ).toBe(401);
  expect(other.findUser).not.toHaveBeenCalled();
  expect(other.authorize).not.toHaveBeenCalled();
});

it.each(['', '_', '__SYSTEM__'])('rejects noncanonical wire tenant %p', async (tenantId) => {
  await fixture();
  const token = jwt.sign(
    { purpose: 'responses_background', responseId, userId, tenantId, sourceKeyId: 'original-key' },
    secret,
    { algorithm: 'HS256', audience: 'librechat-responses-worker', expiresIn: '60s' },
  );
  const f = app();
  expect(
    (
      await request(f.server)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(token, { type: 'bearer' })
    ).status,
  ).toBe(401);
  expect(f.findUser).not.toHaveBeenCalled();
  expect(f.authorize).not.toHaveBeenCalled();
});

it.each(['_', '__SYSTEM__'])(
  'refuses to mint execution authority for internal partition %p',
  async (tenantId) => {
    const record = await fixture('owner');
    expect(() => mintBackgroundResponseWorkerToken({ ...record, tenantId }, secret)).toThrow();
  },
);

it.each(['responses_background', 'responses_resume'])(
  'reports only verified expiration as renewable for %s credentials',
  async (purpose) => {
    const record = await fixture('owner');
    const token = jwt.sign(
      {
        purpose,
        responseId: record.responseId,
        userId,
        sourceKeyId: record.sourceKeyId,
        ...(purpose === 'responses_resume'
          ? { intentId: 'intent', generationCreatedAt: 123, providerExecutionId: 'provider' }
          : {}),
      },
      secret,
      { algorithm: 'HS256', audience: 'librechat-responses-worker', expiresIn: -1 },
    );
    const f = app();
    const result = await request(f.server)
      .post('/')
      .set('x-lc-response-worker', '1')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe(RESPONSE_WORKER_TOKEN_EXPIRED);
    expect(f.findUser).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  },
);

it.each(['signature', 'audience', 'purpose', 'claims'])(
  'keeps an expired token with invalid %s a permanent authentication denial',
  async (invalid) => {
    const record = await fixture('owner');
    const token = jwt.sign(
      {
        purpose: invalid === 'purpose' ? 'other-worker' : 'responses_background',
        responseId: invalid === 'claims' ? 42 : record.responseId,
        userId,
        sourceKeyId: record.sourceKeyId,
      },
      invalid === 'signature' ? 'wrong-secret' : secret,
      {
        algorithm: 'HS256',
        audience: invalid === 'audience' ? 'wrong-audience' : 'librechat-responses-worker',
        expiresIn: -1,
      },
    );
    const f = app();
    const result = await request(f.server)
      .post('/')
      .set('x-lc-response-worker', '1')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe('invalid_response_worker');
    expect(f.findUser).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  'retries an expired delivery credential through real HTTP without bypassing current source policy: allowed=%s',
  async (allowed) => {
    const record = await fixture('owner');
    let admissions = 0;
    const f = app(undefined, async (req, res) => {
      const admitted = getBackgroundResponseWorkerRecord(req);
      if (!admitted) throw new Error('Worker admission missing');
      expect(req.body.input).toBe('Saved input');
      const response = {
        ...buildPendingBackgroundResponse(admitted),
        status: 'in_progress' as const,
      };
      const saved = await storage.publish(admitted, admitted.responseId, admitted.revision, {
        status: 'in_progress',
        generationCreatedAt: 1234,
        responseJSON: JSON.stringify(response),
      });
      if (!saved.ok) throw new Error('Fixture enrollment failed');
      admissions++;
      res.status(202).json(response);
    });
    f.authorize.mockResolvedValue(allowed);
    let clock = Date.now();
    const clockSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const tokens = new Set<string>();
    let attempts = 0;
    const transport = createBackgroundResponseTransport({
      storage,
      getOrigin: () => 'http://127.0.0.1:3088',
      signingSecret: () => secret,
      acknowledgementTimeoutMs: async () => 120000,
      fetch: async (_input, init) => {
        attempts++;
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        tokens.add(headers.authorization);
        if (attempts === 1) clock += 61000;
        const result = await request(f.server).post('/').set(headers).send({});
        return Response.json(result.body, { status: result.status });
      },
    });
    try {
      await expect(transport(record)).rejects.toMatchObject({
        code: RESPONSE_WORKER_TOKEN_EXPIRED,
        certainty: 'definite',
        retryable: true,
      });
      expect(admissions).toBe(0);
      expect(f.authorize).not.toHaveBeenCalled();
      if (allowed) {
        await expect(transport(record)).resolves.toEqual({
          status: 'started',
          generationCreatedAt: 1234,
        });
        expect(admissions).toBe(1);
      } else {
        await expect(transport(record)).rejects.toMatchObject({
          code: 'response_admission_rejected',
          status: 401,
          retryable: false,
        });
        expect(admissions).toBe(0);
        expect((await storage.read({ userId }, responseId))?.generationCreatedAt).toBeUndefined();
      }
      expect(f.authorize).toHaveBeenCalledTimes(1);
      expect(tokens.size).toBe(2);
    } finally {
      clockSpy.mockRestore();
    }
  },
);
it('keeps authenticated tool authority through acknowledgement and releases it after worker settlement', async () => {
  const record = await fixture('owner');
  expect(
    holdResponseWorkerGrantContext({ headers: { 'x-lc-response-worker': '1' } }),
  ).toBeUndefined();
  let settled: Promise<void> | undefined;
  const { server } = app(undefined, (req, res) => {
    const release = holdResponseWorkerGrantContext(req);
    expect(release).toBeDefined();
    const acknowledged = once(res, 'finish');
    res.status(202).end();
    settled = (async () => {
      await acknowledged;
      const current = getMCPRequestContext(req, res);
      expect(current?.cleanupStarted).toBe(false);
      expect(getBackgroundResponseWorkerRecord(req)?.sourceKeyId).toBe(record.sourceKeyId);
      const disconnect = jest.fn();
      current?.connections.set('background-tool', { disconnect });
      await release!();
      expect(current?.cleanupStarted).toBe(true);
      expect(disconnect).toHaveBeenCalledTimes(1);
    })();
  });
  await request(server)
    .post('/')
    .set('x-lc-response-worker', '1')
    .set('Authorization', 'Bearer ' + mintBackgroundResponseWorkerToken(record, secret))
    .expect(202);
  await settled;
});
