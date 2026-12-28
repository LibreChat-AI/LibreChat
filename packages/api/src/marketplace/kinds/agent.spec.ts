import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ListingErrorCodes, MemoryAccess } from 'librechat-data-provider';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import type { AgentDoc, AgentKindDeps, AgentActionDoc } from './agent';
import type { ServerRequest } from '~/types';
import { createAgentKind, agentCapabilities } from './agent';
import { widensCapabilities } from './types';

const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Weather', version: '1' },
  servers: [{ url: 'https://8.8.8.8' }],
  paths: { '/ping': { get: { operationId: 'ping', responses: { '200': { description: 'ok' } } } } },
});

const TENANT = 'tenant-a';
const AUTHOR = new Types.ObjectId();
const LIMITS = { maxFileBytes: 1024, maxVersionBytes: 4096, maxFiles: 10 };

/** A value in every slot an author could have put a credential, so none can be told by name. */
const SECRETS = [
  'sk-live-action-api-key',
  'oauth-client-id-private',
  'oauth-client-secret-value',
  'tool-kwarg-secret',
  'code-env-secret-id',
  'code-workspace-secret',
  'git-secret@example.test',
  'support-secret@example.test',
  'vector-store-secret',
  'avatar-secret-path',
];

const agent: AgentDoc = {
  id: 'agent_source',
  name: 'Helper',
  description: 'Answers questions',
  instructions: 'Be brief.',
  provider: 'openAI',
  model: 'gpt-4o',
  model_parameters: { temperature: 0.2 },
  tools: ['search_mcp_docs', 'calculator', 'ping_action_8---8---8---8'],
  actions: ['8---8---8---8_action_action-1'],
  skills: ['skill-1'],
  skills_enabled: true,
  category: 'general',
  ...({
    tool_kwargs: [{ token: SECRETS[3] }],
    code_environment_id: SECRETS[4],
    code_environment_ids: [SECRETS[4]],
    code_workspace_id: SECRETS[5],
    git_identity: { name: 'n', email: SECRETS[6] },
    support_contact: { name: 'n', email: SECRETS[7] },
    tool_resources: { file_search: { vector_store_ids: [SECRETS[8]] } },
    avatar: { filepath: SECRETS[9], source: 'local' },
    tool_options: { search_mcp_docs: { defer_loading: true } },
  } as object),
};

const action: AgentActionDoc = {
  action_id: 'action-1',
  metadata: {
    domain: '8.8.8.8',
    raw_spec: SPEC,
    auth: {
      type: 'oauth',
      authorization_url: 'https://8.8.8.8/authorize',
      client_url: 'https://8.8.8.8/token',
      scope: 'read',
    },
    ...({
      api_key: SECRETS[0],
      oauth_client_id: SECRETS[1],
      oauth_client_secret: SECRETS[2],
    } as object),
  },
};

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let DOCS_LISTING = '';
let SKILL_LISTING = '';
let sourceId = '';

/** A listing at version 3, published unless a state is given, as the publish flow leaves it. */
async function seedListing(kind: string, state = 'published'): Promise<string> {
  const listing = await mongoose.models.Listing.create({
    kind,
    slug: `${kind}-${new Types.ObjectId().toString()}`,
    ownerId: AUTHOR,
    state,
    visibility: 'tenant',
    card: { name: kind, summary: '', category: '', tags: [] },
    latestVersion: 3,
    tenantId: TENANT,
  });
  return listing._id.toString();
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  DOCS_LISTING = await seedListing('mcpServer');
  SKILL_LISTING = await seedListing('skill');
});

afterEach(async () => {
  for (const model of ['Agent', 'Action', 'MCPServer', 'Skill', 'Listing']) {
    await mongoose.models[model].deleteMany({});
  }
});

/**
 * Seeds the source agent, its actions, the `docs` MCP server and the skill the agent references
 * (the doc's `skills` entries become that skill's id), then wires the kind to the real methods.
 */
async function kindWith(
  doc: AgentDoc,
  options: { actions?: AgentActionDoc[]; listed?: boolean; docsListing?: string } = {},
): Promise<ReturnType<typeof createAgentKind>> {
  const skillId = new Types.ObjectId();
  const agentId = new Types.ObjectId();
  sourceId = agentId.toString();
  await mongoose.models.Agent.collection.insertOne({
    ...doc,
    _id: agentId,
    author: AUTHOR,
    tenantId: TENANT,
    ...(doc.skills ? { skills: doc.skills.map(() => skillId.toString()) } : {}),
  });
  await mongoose.models.Skill.collection.insertOne({
    _id: skillId,
    name: 'skill-one',
    author: AUTHOR,
    tenantId: TENANT,
    marketplace: { listingId: new Types.ObjectId(SKILL_LISTING) },
  });
  await mongoose.models.MCPServer.collection.insertOne({
    serverName: 'docs',
    normalizedServerName: 'docs',
    config: {},
    author: AUTHOR,
    tenantId: TENANT,
    ...(options.listed === false
      ? {}
      : { listingId: new Types.ObjectId(options.docsListing ?? DOCS_LISTING) }),
  });
  /** The fixture agent references `action`, so it is stored unless a test passes its own set. */
  const stored = options.actions ?? (doc.actions?.length ? [action] : []);
  if (stored.length) {
    await mongoose.models.Action.collection.insertMany(
      stored.map((entry) => ({
        ...entry,
        user: AUTHOR,
        agent_id: doc.id,
        tenantId: TENANT,
      })),
    );
  }
  const deps: AgentKindDeps = {
    getAgent: (filter) => methods.getAgent(filter, {}) as never,
    getActions: (query) => methods.getActions(query) as never,
    findMCPServerByServerName: methods.findMCPServerByServerName,
    getSkillById: methods.getSkillById,
    getListingBySource: methods.getListingBySource,
    getListing: methods.getListing,
  };
  return createAgentKind(deps);
}

const reqWith = (actions?: object) => ({ config: { actions } }) as unknown as ServerRequest;
const load = (kind: ReturnType<typeof createAgentKind>, actions?: object) =>
  tenantStorage.run({ tenantId: TENANT }, () =>
    kind.load({ req: reqWith(actions), limits: LIMITS }, sourceId),
  );

describe('agent kind', () => {
  it('projects an agent with a secret in every slot to a payload that carries none of them', async () => {
    const kind = await kindWith(agent, { actions: [action] });

    const loaded = await load(kind);

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    const text = JSON.stringify(loaded.value);
    for (const secret of SECRETS) {
      expect(text).not.toContain(secret);
    }
    expect(kind.schema.safeParse(loaded.value.payload).success).toBe(true);
    expect(loaded.value.payload).toMatchObject({
      tools: ['search_mcp_docs', 'calculator'],
      mcpServers: [{ name: 'docs', listingId: DOCS_LISTING, minVersion: 3 }],
      skills: [{ listingId: SKILL_LISTING, minVersion: 3 }],
      actions: [
        {
          domain: '8.8.8.8',
          operations: ['ping'],
          auth: { type: 'oauth', authorization_url: 'https://8.8.8.8/authorize' },
        },
      ],
    });
    expect(kind.requires?.(loaded.value)).toEqual(
      expect.arrayContaining([
        { listingId: DOCS_LISTING, minVersion: 3 },
        { listingId: SKILL_LISTING, minVersion: 3 },
      ]),
    );
    expect(kind.capabilities(loaded.value)).toEqual(
      expect.arrayContaining([
        'actions:8.8.8.8',
        'oauth:8.8.8.8',
        'needsCredentials',
        'tools:calculator',
        `skills:${SKILL_LISTING}`,
        `servers:${DOCS_LISTING}`,
      ]),
    );
  });

  it('lists an OAuth endpoint off the action domain for review, and none on it', () => {
    const payload = (host: string) =>
      ({
        tools: [],
        skills: [],
        mcpServers: [],
        actions: [
          {
            domain: 'api.tracker.example.com',
            auth: { type: 'oauth', authorization_url: `https://${host}/authorize` },
          },
        ],
      }) as unknown as Parameters<typeof agentCapabilities>[0];
    expect(agentCapabilities(payload('login.evil.example.org'))).toContain(
      'oauthMismatch:login.evil.example.org',
    );
    expect(agentCapabilities(payload('auth.tracker.example.com'))).not.toContain(
      'oauthMismatch:auth.tracker.example.com',
    );
  });

  it.each([
    ['edges', { edges: [{ from: 'a', to: 'b' }] }],
    ['agent_ids', { agent_ids: ['agent_other'] }],
    ['subagents', { subagents: { enabled: true } }],
    ['instructionsPrompt', { instructionsPrompt: { source: 'native', groupId: 'g' } }],
  ])('refuses %s with its path', async (path, extra) => {
    const loaded = await load(await kindWith({ ...agent, ...extra } as AgentDoc));

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.FIELD_UNSUPPORTED, path },
    });
  });

  it('publishes only known scalar model parameters', async () => {
    const doc = {
      ...agent,
      model_parameters: {
        temperature: 0.2,
        max_output_tokens: 512,
        apiKey: 'hunter2',
        nested: { file_ids: ['file-private'] },
      },
    };

    const loaded = await load(await kindWith(doc));

    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect((loaded.value.payload as { model_parameters?: object }).model_parameters).toEqual({
        temperature: 0.2,
        max_output_tokens: 512,
      });
    }
  });

  it('refuses to publish a copy a takedown disabled', async () => {
    const loaded = await load(await kindWith({ ...agent, marketplace: { disabled: true } }));

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.SOURCE_UNAVAILABLE, path: undefined },
    });
  });

  it('refuses an agent whose payload exceeds the agent payload bound', async () => {
    const kind = await kindWith(agent, { actions: [action] });

    const loaded = await tenantStorage.run({ tenantId: TENANT }, () =>
      kind.load(
        {
          req: reqWith(),
          limits: {
            ...LIMITS,
            agents: {
              maxTools: 500,
              maxInstructionsLength: 200_000,
              maxActions: 50,
              maxSpecLength: 1_000_000,
              maxDependencies: 100,
              maxPayloadBytes: SPEC.length,
            },
          },
        },
        sourceId,
      ),
    );

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.VERSION_TOO_LARGE, path: 'actions' },
    });
  });

  it('refuses an MCP server with no listing, naming the tool that needs it', async () => {
    const loaded = await load(await kindWith(agent, { listed: false }));

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.DEPENDENCY_MISSING, path: 'tools.search_mcp_docs' },
    });
  });

  it('refuses an agent whose referenced action no longer exists', async () => {
    const loaded = await load(await kindWith(agent, { actions: [] }));

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.DEPENDENCY_MISSING, path: 'actions.0' },
    });
  });

  it('refuses an MCP server that is neither stored nor configured by the deployment', async () => {
    const loaded = await load(
      await kindWith({ ...agent, tools: ['search_mcp_ghost'] } as AgentDoc),
    );

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.DEPENDENCY_MISSING, path: 'mcpServers.ghost' },
    });
  });

  it('refuses an MCP server whose listing is not published, naming the tool that needs it', async () => {
    const draft = await seedListing('mcpServer', 'draft');

    const loaded = await load(await kindWith(agent, { docsListing: draft }));

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.DEPENDENCY_MISSING, path: 'tools.search_mcp_docs' },
    });
  });

  it('leaves out skills the source never turned on and actions the agent does not reference', async () => {
    const stray: AgentActionDoc = { ...action, action_id: 'unreferenced' };
    const kind = await kindWith(
      { ...agent, skills_enabled: undefined },
      { actions: [action, stray] },
    );

    const loaded = await load(kind);

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.value.payload).toMatchObject({ skills: [], actions: [{ operations: ['ping'] }] });
    expect((loaded.value.payload as { actions: unknown[] }).actions).toHaveLength(1);
  });

  it('publishes what the agent does with memories, when its owner chose that', async () => {
    const chosen = await load(await kindWith({ ...agent, memory_access: MemoryAccess.none }));
    expect(chosen).toMatchObject({ ok: true, value: { payload: { memory_access: 'none' } } });
  });

  it('publishes no memory access when its owner chose none', async () => {
    const unset = await load(await kindWith({ ...agent, memory_access: null }));
    expect(unset.ok).toBe(true);
    expect(unset.ok && unset.value.payload).not.toHaveProperty('memory_access');
  });

  it('refuses to publish an agent whose skills scope is all', async () => {
    const loaded = await load(await kindWith({ ...agent, skills_scope: 'all' }));

    expect(loaded).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.INVALID, path: 'skills_scope' },
    });
  });

  it('refuses an action whose domain is outside actions.allowedDomains', async () => {
    const kind = await kindWith(agent, { actions: [action] });

    expect((await load(kind, { allowedDomains: ['8.8.8.8'] })).ok).toBe(true);
    expect(await load(kind, { allowedDomains: ['api.allowed.example'] })).toEqual({
      ok: false,
      error: { code: ListingErrorCodes.HOST_UNRESOLVED, path: 'actions.0.domain' },
    });
  });

  it('a new operation on an approved host widens the version', async () => {
    const kind = await kindWith(agent, { actions: [action] });
    const loaded = await load(kind);
    if (!loaded.ok) {
      throw new Error('load failed');
    }
    const payload = loaded.value.payload as { actions: Array<{ operations?: string[] }> };
    const approved = kind.capabilities(loaded.value);
    const wider = {
      ...loaded.value,
      payload: { ...payload, actions: [{ ...payload.actions[0], operations: ['ping', 'drop'] }] },
    };

    expect(widensCapabilities(kind.capabilities(loaded.value), approved)).toBe(false);
    expect(widensCapabilities(kind.capabilities(wider), approved)).toBe(true);
  });
});
