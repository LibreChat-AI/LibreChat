import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Agent as Dispatcher, buildConnector } from 'undici';
import { createMethods, createModels, tenantStorage } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  FileSources,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
  ResourceType,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { AddressInfo, Socket } from 'node:net';
import type { Response } from 'express';
import type { InitializeAgentDbMethods } from '../../initialize';
import type { BoundedSteerTransport } from '../transport';
import { clearRedisTestPrefix, createRedisTestClient } from '~/stream/__tests__/helpers/redis';
import { beginPrimaryAgentAccess, createPrimaryAgentAccess } from '../../authorized';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { createChatFinalization } from '~/stream/chatFinalization';
import { createBoundedSteerTransport } from '../transport';
import { createOwnedLiveSteerApproval } from '../owner';
import { withLiveSteerDelivery } from '../delivery';
import { withBoundedSteer } from '../bounded';
import * as proxy from '~/utils/proxy';
import * as spend from '../spend';

const models = createModels(mongoose);
const tenantId = 'tenant';
const user = models.User.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId, role: 'USER' });
const actor = { id: user.id, tenantId };
const model = spend.steerModel;
const agent = {
  tenantId,
  id: 'agent_saved',
  name: 'Saved agent',
  model,
  provider: EModelEndpoint.openAI,
  text_only: true,
  version: 1,
  description: null,
  created_at: 1,
  avatar: null,
  instructions: 'Answer in plain text.',
  model_parameters: {
    temperature: null,
    maxContextTokens: null,
    max_context_tokens: null,
    max_output_tokens: 100,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
    useResponsesApi: false,
  },
} satisfies Agent & { tenantId: string; version: number };
const text = 'Original turn.';
const steer = 'Approved follow-up.';
const initialMicrousd = 408_900;
const maxSpendMicrousd = 410_000;
const limits = { initialMicrousd, runMicrousd: initialMicrousd + maxSpendMicrousd };
const originalEnv = process.env;
const createSpend = spend.createSteerRunSpend;
type Reply = 'ok' | 'overflow' | 'redirect' | 'rate' | 'lost' | 'partial' | 'misdirected' | 'hang';
const error = (message: string, code?: string) => JSON.stringify({ error: { message, code } });

beforeEach(() => {
  process.env = { ...originalEnv, OPENAI_API_KEY: 'loopback-placeholder' };
  for (const name of [
    'PROXY',
    'proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'OPENAI_REVERSE_PROXY',
    'OPENAI_ORGANIZATION',
    'OPENAI_PROJECT',
  ])
    delete process.env[name];
});
afterEach(() => {
  process.env = originalEnv;
});

async function fixture(
  replies: Reply[],
  invoke: (
    data: Awaited<ReturnType<typeof setup>> & {
      sockets: Set<Socket>;
      dispatcher: Dispatcher;
      received: Promise<Socket>;
    },
  ) => Promise<void>,
  options?: { store: RedisJobStore; methods: ReturnType<typeof createMethods> },
) {
  const requests: Array<{ method?: string; url?: string; body: unknown }> = [];
  const sockets = new Set<Socket>();
  const { promise: received, resolve: receive } = Promise.withResolvers<Socket>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    requests.push({
      method: req.method,
      url: req.url,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    const reply = replies[requests.length - 1];
    if (reply === 'hang') {
      receive(req.socket);
      return;
    }
    if (reply === 'redirect') return res.writeHead(307, { location: '/forbidden' }).end();
    if (reply === 'lost') return req.socket.destroy();
    if (reply === 'rate') return res.writeHead(429).end(error('retry later'));
    if (reply === 'misdirected') return res.writeHead(421).end(error('misdirected'));
    if (reply === 'overflow') {
      return res
        .writeHead(400)
        .end(
          error(
            'Maximum context length is 16000 tokens. However, you requested 17000 tokens.',
            'context_length_exceeded',
          ),
        );
    }
    if (reply === undefined) return res.writeHead(500).end(error('unexpected request'));
    const chunk = {
      id: 'loopback',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [
        { index: 0, delta: { role: 'assistant', content: 'Answer.' }, finish_reason: 'stop' },
      ],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    if (reply === 'partial') return req.socket.destroy();
    return res.end('data: [DONE]\n\n');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const jobs = new GenerationJobManagerClass({ jobStore: options?.store });
  const connect = buildConnector({});
  const dispatcher = new Dispatcher({
    connections: 1,
    connect(target, callback) {
      if (target.hostname !== 'api.openai.com' || target.protocol !== 'https:') {
        return callback(new Error('Unexpected socket target'), null);
      }
      return connect(
        {
          hostname: '127.0.0.1',
          protocol: 'http:',
          port: String((server.address() as AddressInfo).port),
        },
        callback,
      );
    },
  });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(0, '127.0.0.1', resolve),
    );
    jest.spyOn(proxy, 'getDirectDispatcher').mockReturnValue(dispatcher);
    const transport = createBoundedSteerTransport({});
    await tenantStorage.run({ tenantId, userId: actor.id }, async () => {
      await invoke({
        ...(await setup(jobs, requests, transport, options?.methods)),
        sockets,
        dispatcher,
        received,
      });
    });
  } finally {
    await dispatcher.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await jobs.destroy({ settlementBudgetMs: 0 });
    jest.restoreAllMocks();
  }
}

async function setup(
  jobs: GenerationJobManagerClass,
  requests: unknown[],
  transport: BoundedSteerTransport,
  methods?: ReturnType<typeof createMethods>,
) {
  const conversationId = new mongoose.Types.ObjectId().toString();
  const job = await jobs.createJob(conversationId, actor.id, conversationId, {
    initialMetadata: { endpoint: 'agents', agent_id: agent.id, generationProtocolVersion: 2 },
  });
  const executionId = job.metadata.providerExecutionId!;
  const signal = job.abortController.signal;
  const finalization = createChatFinalization({
    jobs,
    streamId: conversationId,
    createdAt: job.createdAt,
    claimProviderOwner: true,
    provider: executionId,
    signal,
    failure: {
      req: {},
      read: () => ({ content: [], turn: {} }),
      save: async () => {},
      settle: async () => {},
    },
  });
  const executionOwnerId = (await finalization.begin())!;
  const execution = {
    conversationId,
    createdAt: job.createdAt,
    userId: actor.id,
    tenantId,
    executionId,
    executionOwnerId,
    signal,
    agentId: agent.id,
    provider: agent.provider,
    model,
  };
  const scope = {
    ...execution,
    digest: createHash('sha256').update(steer).digest('hex'),
    maxSpendMicrousd,
  };
  const stored = models.Agent.hydrate({ id: agent.id, tenantId });
  const role = models.Role.hydrate({
    name: 'USER',
    tenantId,
    permissions: { AGENTS: { USE: true } },
  });
  const db = {
    getUserById: async () => user,
    getAgent: async () => stored,
    getRoleByName: async () => role,
    getUserPrincipals: async () => [{ principalType: PrincipalType.USER, principalId: actor.id }],
    findAccessibleResources: jest.fn(
      async (
        ..._args: Parameters<
          Parameters<typeof createOwnedLiveSteerApproval>[4]['findAccessibleResources']
        >
      ) => [stored._id],
    ),
    getProjectFiles: async () => null,
    getUserKey: async () => '',
    getUserKeyValues: async () => ({}),
    getFiles: async () => [],
    getConvoFiles: async () => [],
    getToolFilesByIds: async () => [],
    recordFilesUsage: async () => {},
  } satisfies InitializeAgentDbMethods & Parameters<typeof createOwnedLiveSteerApproval>[4];
  const req = {
    user,
    params: {},
    body: { endpoint: EModelEndpoint.agents, agent_id: agent.id },
    config: {
      config: {},
      modelSpecs: undefined,
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      summarization: { enabled: true, provider: 'openAI', model: 'must-not-run' },
    } satisfies AppConfig,
  };
  const approve = async () => {
    const expiresAt = Date.now() + 20_000;
    const result = await createOwnedLiveSteerApproval(actor, scope, expiresAt, jobs, db);
    if (!result.ok) throw new Error(result.code);
    return { scope, expiresAt, consume: result.consume };
  };
  // Count attempts at the gate, separately from requests received by the socket.
  const fetches: jest.Mock[] = [];
  jest.spyOn(spend, 'createSteerRunSpend').mockImplementation((...args) => {
    const ledger = createSpend(...args);
    const wrap = (config: typeof ledger.initial) => {
      const fetch = jest.fn(config.fetch);
      fetches.push(fetch);
      return { ...config, fetch };
    };
    return {
      initial: wrap(ledger.initial),
      continuation: (...args) => wrap(ledger.continuation(...args)),
    };
  });
  const deliver = async (
    invoke: Parameters<typeof withLiveSteerDelivery>[4],
    cap = limits,
    decisionMs = 30_000,
  ) => {
    const access = methods ?? db;
    const remember = beginPrimaryAgentAccess(req);
    if (methods != null) {
      const saved = await methods.getAgentWithVersionCount({ id: agent.id, tenantId });
      if (!saved || saved.provider !== EModelEndpoint.openAI)
        throw new Error('Missing fixture agent');
      const principals = await methods.getUserPrincipals({ userId: actor.id, role: user.role });
      const allowed = await methods.findAccessibleResources(
        principals,
        ResourceType.AGENT,
        PermissionBits.VIEW,
        [saved._id],
        true,
      );
      if (!allowed.length) throw new Error('Missing fixture VIEW grant');
      remember(saved.id, {
        ...agent,
        tenantId: saved.tenantId,
        provider: saved.provider,
        model: saved.model,
        text_only: saved.text_only,
        instructions: saved.instructions,
        version: saved.version,
      });
    } else {
      remember(agent.id, agent);
    }
    try {
      return await withLiveSteerDelivery(
        req,
        execution,
        { text, limits: cap, decisionMs },
        {
          db: {
            getUserById: access.getUserById,
            getRoleByName: access.getRoleByName,
            getAgent: access.getAgent,
            getUserPrincipals: access.getUserPrincipals,
            findAccessibleResources: access.findAccessibleResources,
            getProjectFiles: access.getProjectFiles,
            getUserKey: access.getUserKey,
            getUserKeyValues: access.getUserKeyValues,
            getConvoFiles: access.getConvoFiles,
            getToolFilesByIds: access.getToolFilesByIds,
            recordFilesUsage: access.recordFilesUsage,
            getFiles: async () => {
              throw new Error('Unexpected file read');
            },
          },
          jobs,
          transport,
          publicGlobalPricing: (key) => key === 'loopback-placeholder',
        },
        invoke,
      );
    } finally {
      await finalization.drain();
    }
  };
  const run = async (
    invoke: Parameters<typeof withBoundedSteer>[4],
    options?: {
      saved?: Agent & { tenantId: string; version: number };
      admit?: boolean;
      transport?: BoundedSteerTransport | null;
      initialMicrousd?: number;
    },
  ) => {
    const admission = createPrimaryAgentAccess({
      checkAdded: async (_req, _res, next) => {
        next();
      },
      resourceMiddleware: (id) => async (req, _res, next) => {
        const resource = await db.getAgent();
        const principals = await db.getUserPrincipals();
        const allowed = await db.findAccessibleResources(
          principals,
          ResourceType.AGENT,
          PermissionBits.VIEW,
          [resource._id],
          true,
        );
        if (id !== resource.id || !allowed.length || options?.admit === false) return;
        req.resourceAccess = { resourceInfo: options?.saved ?? agent };
        await next();
      },
      logError: (cause) => {
        throw cause;
      },
    });
    await admission(req, {} as Response, () => {});
    try {
      return await withBoundedSteer(
        req,
        execution,
        {
          text,
          limits: { ...limits, initialMicrousd: options?.initialMicrousd ?? initialMicrousd },
        },
        {
          db,
          jobs,
          transport:
            options?.transport === undefined ? transport : (options.transport ?? undefined),
          publicGlobalPricing: (key) => key === 'loopback-placeholder',
        },
        invoke,
      );
    } finally {
      await finalization.drain();
    }
  };
  return { run, approve, deliver, requests, fetches, scope, acl: db.findAccessibleResources };
}

it('sends only the admitted initial turn and the exact one-shot owner-approved continuation', async () => {
  await fixture(['ok', 'ok'], async ({ run, approve, requests, fetches, scope, acl }) => {
    await run(async (legs) => {
      const approval = await approve();
      expect(await legs.initial()).toBe('Answer.');
      expect(() => legs.initial()).toThrow('SPEND_USED');
      const next = legs.continue(steer, approval);
      await expect(legs.continue(steer, approval)).rejects.toThrow('SPEND_USED');
      await expect(next).resolves.toBe('Answer.');
      expect(acl).toHaveBeenCalledTimes(3);
      await expect(approval.consume(actor, scope)).resolves.toMatchObject({
        code: 'APPROVAL_USED',
      });
    });
    const messages = [
      { role: 'developer', content: agent.instructions },
      { role: 'user', content: text },
    ];
    const body = {
      model,
      service_tier: 'default',
      max_completion_tokens: 100,
      stream: true,
      stream_options: { include_usage: true },
      store: false,
    };
    expect(requests).toEqual([
      { method: 'POST', url: '/v1/chat/completions', body: { ...body, messages } },
      {
        method: 'POST',
        url: '/v1/chat/completions',
        body: {
          ...body,
          messages: [messages[0], { role: 'user', content: steer }],
        },
      },
    ]);
    expect(fetches.map((fetch) => fetch.mock.calls.length)).toEqual([1, 1]);
  });
});

it.each(['altered', 'consumed', 'fabricated'] as const)(
  'does not send a continuation with %s approval',
  async (kind) => {
    await fixture(['ok'], async ({ run, approve, requests, scope }) => {
      await run(async (legs) => {
        const approval = await approve();
        await legs.initial();
        if (kind === 'consumed') expect(await approval.consume(actor, scope)).toEqual({ ok: true });
        const receipt =
          kind === 'fabricated'
            ? { ...approval, consume: async () => ({ ok: true as const }) }
            : approval;
        await expect(
          legs.continue(kind === 'altered' ? 'Other text' : steer, receipt),
        ).rejects.toThrow();
      });
      expect(requests).toHaveLength(1);
    });
  },
);

it.each<Reply>(['overflow', 'redirect', 'rate', 'lost', 'partial', 'misdirected'])(
  'never replays a spent leg after %s',
  async (reply) => {
    for (const continuation of [false, true]) {
      await fixture(
        continuation ? ['ok', reply] : [reply],
        async ({ run, approve, requests, fetches, acl }) => {
          await run(async (legs) => {
            const approval = await approve();
            if (continuation) {
              await legs.initial();
              await expect(legs.continue(steer, approval)).rejects.toThrow();
            } else {
              await expect(legs.initial()).rejects.toThrow();
              await expect(legs.continue(steer, approval)).rejects.toThrow();
            }
            expect(acl).toHaveBeenCalledTimes(continuation ? 3 : 2);
            await expect(legs.continue(steer, approval)).rejects.toThrow('SPEND_USED');
          });
          expect(requests).toHaveLength(continuation ? 2 : 1);
          const last = fetches[fetches.length - 1];
          expect(last).toHaveBeenCalledTimes(reply === 'overflow' ? 2 : 1);
          if (reply === 'overflow') {
            await expect(last.mock.results[1].value).rejects.toMatchObject({ code: 'SPEND_USED' });
          }
        },
      );
    }
  },
);

it.each([
  { admit: false },
  { transport: null },
  { saved: { ...agent, text_only: false } },
  { saved: { ...agent, model_parameters: { ...agent.model_parameters, useResponsesApi: true } } },
  { saved: { ...agent, tools: ['file_search'] } },
  { initialMicrousd: initialMicrousd - 1 },
])('fails closed before transport for unsupported admission or spend: %j', async (options) => {
  await fixture([], async ({ run, requests }) => {
    await expect(run((legs) => legs.initial(), options)).rejects.toThrow();
    expect(requests).toEqual([]);
  });
});

it('aborts a live request when its host exits without closing the dispatcher', async () => {
  await fixture(['hang'], async ({ run, requests, dispatcher, received }) => {
    let initial: Promise<string> | undefined;
    let disconnected: Promise<void> | undefined;
    await expect(
      run(async (legs) => {
        initial = legs.initial();
        const socket = await received;
        disconnected = new Promise((resolve) => socket.once('close', () => resolve()));
        return 'host exited';
      }),
    ).resolves.toBe('host exited');
    await expect(initial).rejects.toThrow();
    await disconnected;
    expect(dispatcher.closed).toBe(false);
    expect(dispatcher.destroyed).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

it('resets the initial connection without closing the shared dispatcher before the next leg', async () => {
  await fixture(['ok', 'ok'], async ({ deliver, requests, sockets, dispatcher }) => {
    await deliver(async (owner) => {
      const expires = () => Date.now() + 5_000;
      await expect(owner.approve(actor, steer, maxSpendMicrousd, expires())).resolves.toMatchObject(
        {
          code: 'DECISION_NOT_OPEN',
        },
      );
      expect(requests).toHaveLength(0);
      expect(await owner.initial()).toBe('Answer.');
      // Let the loopback server observe the request connection closing.
      await Promise.all(
        [...sockets].map(
          (socket) =>
            new Promise<void>((resolve) => {
              socket.once('close', resolve);
            }),
        ),
      );
      expect(sockets.size).toBe(0);
      expect(dispatcher.closed).toBe(false);
      expect(dispatcher.destroyed).toBe(false);
      await expect(owner.deliver(actor, 'missing', steer)).resolves.toMatchObject({
        code: 'APPROVAL_REQUIRED',
      });
      expect(requests).toHaveLength(1);
      const approval = await owner.approve(actor, steer, maxSpendMicrousd, expires());
      if (!approval.ok) throw new Error(approval.code);
      await expect(owner.deliver(actor, approval.approvalId, 'different')).resolves.toMatchObject({
        code: 'APPROVAL_MISMATCH',
      });
      expect(requests).toHaveLength(1);
      const send = owner.deliver(actor, approval.approvalId, steer);
      await expect(owner.deliver(actor, approval.approvalId, steer)).resolves.toMatchObject({
        code: 'APPROVAL_USED',
      });
      await expect(send).resolves.toEqual({ ok: true, answer: 'Answer.' });
    });
    expect(requests).toHaveLength(2);
  });
});

it('does not renew the owner window through an approval with a later expiry', async () => {
  await fixture(['ok'], async ({ deliver, requests }) => {
    await deliver(
      async (owner) => {
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
        try {
          await owner.initial();
          const approval = await owner.approve(actor, steer, maxSpendMicrousd, now + 20_000);
          if (!approval.ok) throw new Error(approval.code);
          clock.mockReturnValue(now + 1_000);
          await expect(owner.deliver(actor, approval.approvalId, steer)).resolves.toMatchObject({
            code: 'APPROVAL_EXPIRED',
          });
        } finally {
          clock.mockRestore();
        }
      },
      limits,
      1_000,
    );
    expect(requests).toHaveLength(1);
  });
});

it('refuses an over-budget approval before sending a second request', async () => {
  await fixture(['ok'], async ({ deliver, requests, fetches }) => {
    await deliver(async (owner) => {
      await owner.initial();
      const approval = await owner.approve(actor, steer, maxSpendMicrousd + 1, Date.now() + 5_000);
      if (!approval.ok) throw new Error(approval.code);
      await expect(owner.deliver(actor, approval.approvalId, steer)).rejects.toThrow();
      await expect(fetches[1].mock.results[0].value).rejects.toMatchObject({ code: 'SPEND_LIMIT' });
    });
    expect(requests).toHaveLength(1);
  });
});

it('does no feature work by default', async () => {
  const touch = jest.fn(() => {
    throw new Error('disabled path touched a dependency');
  });
  const unused = new Proxy({}, { get: touch }) as never;
  await expect(withLiveSteerDelivery(unused, unused, { text }, unused, touch)).resolves.toEqual({
    ok: false,
    code: 'DISABLED',
  });
  expect(touch).not.toHaveBeenCalled();
});

/** The agents integration lane sets REDIS_URI; `afterEach` deletes this suite's prefixed keys. */
const integration = process.env.REDIS_URI ? describe : describe.skip;
integration('owner delivery with Mongo ACL and Redis job ownership', () => {
  let mongo: MongoMemoryServer;
  const methods = createMethods(mongoose);
  const keyPrefix = `bounded-${new mongoose.Types.ObjectId()}:`;
  let redis: ReturnType<typeof createRedisTestClient>;
  let store: RedisJobStore;
  let grant: mongoose.Types.ObjectId;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    redis = createRedisTestClient(keyPrefix);
    await redis.connect();
    await tenantStorage.run({ tenantId }, async () => {
      await models.User.create({ _id: user._id, role: user.role, email: 'owner@example.test' });
      await models.Role.create({ name: user.role, permissions: { AGENTS: { USE: true } } });
      const saved = await models.Agent.create({ ...agent, author: user._id });
      grant = (
        await models.AclEntry.create({
          principalType: PrincipalType.USER,
          principalModel: PrincipalModel.USER,
          principalId: user._id,
          resourceType: ResourceType.AGENT,
          resourceId: saved._id,
          permBits: PermissionBits.VIEW,
        })
      )._id;
    });
  }, 60_000);

  beforeEach(async () => {
    store = new RedisJobStore(redis, { runningTtl: 60 });
    await store.initialize();
    await tenantStorage.run({ tenantId }, () =>
      models.AclEntry.updateOne(
        { _id: grant },
        {
          $set: { permBits: PermissionBits.VIEW },
        },
      ),
    );
  });

  afterEach(async () => {
    if (redis) await clearRedisTestPrefix(redis, keyPrefix);
  });

  afterAll(async () => {
    redis?.disconnect();
    await mongoose.disconnect();
    await mongo?.stop();
  });

  it('matches one owner approval to one delivery without releasing the receipt to callers', async () => {
    await fixture(
      ['ok', 'ok'],
      async ({ deliver, requests }) => {
        await deliver(async ({ initial, approve, deliver }) => {
          expect(await initial()).toBe('Answer.');
          const expiresAt = Date.now() + 20_000;
          const stranger = { ...actor, tenantId: 'other' };
          await expect(
            approve(stranger, steer, maxSpendMicrousd, expiresAt),
          ).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
          const issuing = approve(actor, steer, maxSpendMicrousd, expiresAt);
          await expect(approve(actor, steer, maxSpendMicrousd, expiresAt)).resolves.toMatchObject({
            code: 'APPROVAL_USED',
          });
          const approval = await issuing;
          if (!approval.ok) throw new Error(approval.code);
          const { approvalId } = approval;
          await expect(deliver(stranger, approvalId, steer)).resolves.toMatchObject({
            code: 'UNAUTHORIZED',
          });
          await expect(deliver(actor, 'other', steer)).resolves.toMatchObject({
            code: 'APPROVAL_REQUIRED',
          });
          await expect(deliver(actor, approvalId, 'different')).resolves.toMatchObject({
            code: 'APPROVAL_MISMATCH',
          });
          const pending = deliver(actor, approvalId, steer);
          await expect(deliver(actor, approvalId, steer)).resolves.toMatchObject({
            code: 'APPROVAL_USED',
          });
          await expect(pending).resolves.toEqual({ ok: true, answer: 'Answer.' });
        });
        expect(requests).toHaveLength(2);
      },
      { store, methods },
    );
  });

  it.each(['revoked', 'expired', 'replaced', 'paused', 'cap'] as const)(
    'never sends the second leg after %s',
    async (kind) => {
      await fixture(
        ['ok'],
        async ({ deliver, requests, scope, fetches }) => {
          await deliver(async ({ initial, approve, deliver }) => {
            expect(await initial()).toBe('Answer.');
            const expiresAt = Date.now() + 20_000;
            const approval = await approve(
              actor,
              steer,
              kind === 'cap' ? maxSpendMicrousd + 1 : maxSpendMicrousd,
              expiresAt,
            );
            if (!approval.ok) throw new Error(approval.code);
            if (kind === 'revoked') {
              await models.AclEntry.updateOne({ _id: grant }, { $set: { permBits: 0 } });
            } else if (kind === 'replaced') {
              await store.updateJob(scope.conversationId, {
                providerExecutionOwnerId: 'replacement',
              });
            } else if (kind === 'paused') {
              await store.updateJob(scope.conversationId, { status: 'requires_action' });
            } else if (kind === 'expired') {
              jest.spyOn(Date, 'now').mockReturnValue(expiresAt);
            }
            const pending = deliver(actor, approval.approvalId, steer);
            if (kind === 'expired') {
              await expect(pending).resolves.toMatchObject({ code: 'APPROVAL_EXPIRED' });
              jest.restoreAllMocks();
            } else {
              await expect(pending).rejects.toThrow();
              await expect(fetches[1].mock.results[0].value).rejects.toMatchObject({
                code: kind === 'cap' ? 'SPEND_LIMIT' : 'SPEND_APPROVAL',
              });
            }
          });
          expect(requests).toHaveLength(1);
        },
        { store, methods },
      );
    },
  );

  it('does not transfer an approval ID to a different owner invocation', async () => {
    let stale = '';
    await fixture(
      ['ok'],
      async ({ deliver, requests }) => {
        await deliver(async ({ initial, approve }) => {
          expect(await initial()).toBe('Answer.');
          const approval = await approve(actor, steer, maxSpendMicrousd, Date.now() + 20_000);
          if (!approval.ok) throw new Error(approval.code);
          stale = approval.approvalId;
        });
        expect(requests).toHaveLength(1);
      },
      { store, methods },
    );
    store = new RedisJobStore(redis, { runningTtl: 60 });
    await store.initialize();
    await fixture(
      ['ok'],
      async ({ deliver, requests }) => {
        await deliver(async ({ initial, approve, deliver }) => {
          expect(await initial()).toBe('Answer.');
          const approval = await approve(actor, steer, maxSpendMicrousd, Date.now() + 20_000);
          if (!approval.ok) throw new Error(approval.code);
          await expect(deliver(actor, stale, steer)).resolves.toMatchObject({
            code: 'APPROVAL_REQUIRED',
          });
        });
        expect(requests).toHaveLength(1);
      },
      { store, methods },
    );
  });

  it('does not send an initial leg over its pre-established cap', async () => {
    await fixture(
      [],
      async ({ deliver, requests, fetches }) => {
        await expect(
          deliver((owner) => owner.initial(), {
            ...limits,
            initialMicrousd: initialMicrousd - 1,
          }),
        ).rejects.toThrow();
        await expect(fetches[0].mock.results[0].value).rejects.toMatchObject({
          code: 'SPEND_LIMIT',
        });
        expect(requests).toEqual([]);
      },
      { store, methods },
    );
  });
});
