import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createModels, tenantStorage } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  FileSources,
  PrincipalType,
  PermissionBits,
  ResourceType,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import type { Response } from 'express';
import type { InitializeAgentDbMethods } from '../../initialize';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createChatFinalization } from '~/stream/chatFinalization';
import { createPrimaryAgentAccess } from '../../authorized';
import { createOwnedLiveSteerApproval } from '../owner';
import { withBoundedSteer } from '../bounded';
import * as spend from '../spend';

// Preserve the production origin, HTTP stack and pool. Only the external socket is replaced.
let mockPort: number;
jest.mock('undici', () => {
  const undici = jest.requireActual<typeof import('undici')>('undici');
  return {
    ...undici,
    Pool: class extends undici.Pool {
      constructor(
        origin: string,
        options: NonNullable<ConstructorParameters<typeof undici.Pool>[1]>,
      ) {
        if (origin !== 'https://api.openai.com') throw new Error('Unexpected origin');
        super(origin, {
          ...options,
          connect: (target, callback) => {
            if (target.hostname !== 'api.openai.com' || target.protocol !== 'https:') {
              return callback(new Error('Unexpected socket target'), null);
            }
            return undici.buildConnector({})(
              {
                hostname: '127.0.0.1',
                protocol: 'http:',
                port: String(mockPort),
              },
              callback,
            );
          },
        });
      }
    },
  };
});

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
type Reply = 'ok' | 'overflow' | 'redirect' | 'rate' | 'lost' | 'partial' | 'misdirected';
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
  invoke: (data: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  const requests: Array<{ method?: string; url?: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    requests.push({
      method: req.method,
      url: req.url,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    const reply = replies[requests.length - 1];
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
  const jobs = new GenerationJobManagerClass();
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(0, '127.0.0.1', resolve),
    );
    mockPort = (server.address() as AddressInfo).port;
    await tenantStorage.run({ tenantId, userId: actor.id }, async () => {
      await invoke(await setup(jobs, requests));
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await jobs.destroy({ settlementBudgetMs: 0 });
    jest.restoreAllMocks();
  }
}

async function setup(jobs: GenerationJobManagerClass, requests: unknown[]) {
  const conversationId = 'bounded-conversation';
  const job = await jobs.createJob(conversationId, actor.id, conversationId, {
    initialMetadata: { endpoint: 'agents', agent_id: agent.id, generationProtocolVersion: 2 },
  });
  const executionId = job.metadata.providerExecutionId!;
  const signal = job.abortController.signal;
  const finalization = createChatFinalization({
    jobs,
    streamId: conversationId,
    createdAt: job.createdAt,
    generationProtocolVersion: 2,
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
  const run = async (
    invoke: Parameters<typeof withBoundedSteer>[4],
    options?: {
      saved?: Agent & { tenantId: string; version: number };
      admit?: boolean;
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
        { db, jobs, publicGlobalPricing: (key) => key === 'loopback-placeholder' },
        invoke,
      );
    } finally {
      await finalization.drain();
    }
  };
  return { run, approve, requests, fetches, scope, acl: db.findAccessibleResources };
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
          messages: [
            ...messages,
            { role: 'assistant', content: 'Answer.' },
            { role: 'user', content: steer },
          ],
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
