import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import {
  SystemRoles,
  ResourceType,
  PrincipalType,
  PermissionBits,
  PrincipalModel,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { AllMethods, IAgent, IUser } from '@librechat/data-schemas';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { FiltersConfig } from 'librechat-data-provider';
import type { Types } from 'mongoose';
import type { AgentBuilderAgent, AgentBuilderDeps, AgentBuilderUser } from './builder';
import type { ServerRequest } from '~/types';
import {
  getBuilderAgent,
  listBuilderAgents,
  GET_AGENT_TOOL_NAME,
  LIST_AGENTS_TOOL_NAME,
  buildAgentBuilderTool,
  createAgentBuilderTool,
  resolveAgentBuilderTools,
  registerAgentBuilderTools,
  resolveAgentBuilderLimits,
  AGENT_BUILDER_READ_TOOL_NAMES,
  createAgentBuilderToolResolver,
} from './builder';
import { generateCapabilityCheck } from '~/middleware/capabilities';
import { AccessControlService } from '~/acl/accessControlService';
import { applyDeferredToolLoading } from './deferral';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

type AgentRecord = IAgent & { _id: Types.ObjectId };

let mongoServer: MongoMemoryServer;
let methods: AllMethods;
let deps: AgentBuilderDeps<AgentBuilderUser>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  const acl = new AccessControlService(mongoose);
  const { hasCapability } = generateCapabilityCheck({
    getUserPrincipals: methods.getUserPrincipals,
    hasCapabilityForPrincipals: methods.hasCapabilityForPrincipals,
  });
  deps = {
    getAgent: async (agentId) =>
      (await methods.getAgent({ id: agentId })) as AgentBuilderAgent | null,
    hasCapability: (user, capability) =>
      hasCapability({ id: user.id, role: user.role ?? '', tenantId: user.tenantId }, capability),
    checkPermission: (params) =>
      acl.checkPermission({ ...params, resourceId: params.resourceId as Types.ObjectId }),
    findAccessibleResources: (params) => acl.findAccessibleResources(params),
    getListAgentsByAccess: (params) => methods.getListAgentsByAccess(params),
  };
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await methods.seedSystemGrants();
});

async function createUser(role: string = SystemRoles.USER): Promise<AgentBuilderUser> {
  const user = await mongoose.models.User.create({
    name: 'User',
    email: `${new mongoose.Types.ObjectId().toString()}@test.com`,
    password: 'password123',
    provider: 'local',
    role,
  });
  return { id: user._id.toString(), role };
}

async function createAgentFor(
  author: AgentBuilderUser,
  fields: Partial<IAgent> = {},
): Promise<AgentRecord> {
  return (await methods.createAgent({
    id: `agent_${new mongoose.Types.ObjectId().toString()}`,
    name: 'Agent',
    description: 'Helps with things',
    provider: 'openai',
    model: 'gpt-4o',
    instructions: 'Be brief.',
    tools: ['web_search'],
    author: new mongoose.Types.ObjectId(author.id),
    ...fields,
  })) as AgentRecord;
}

async function grant(user: AgentBuilderUser, agent: AgentRecord, permBits: number) {
  await mongoose.models.AclEntry.create({
    principalType: PrincipalType.USER,
    principalId: new mongoose.Types.ObjectId(user.id),
    principalModel: PrincipalModel.USER,
    resourceType: ResourceType.AGENT,
    resourceId: agent._id,
    permBits,
    grantedBy: new mongoose.Types.ObjectId(user.id),
  });
}

const EDIT = PermissionBits.VIEW | PermissionBits.EDIT;

describe('listBuilderAgents', () => {
  it('lists only agents the user can view, with fixed fields', async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const shared = await createAgentFor(owner, { name: 'Shared' });
    await createAgentFor(owner, { name: 'Private' });
    await grant(viewer, shared, PermissionBits.VIEW);

    const result = await listBuilderAgents(viewer, {}, deps);

    expect(result).toEqual({
      ok: true,
      value: { agents: [{ id: shared.id, name: 'Shared', description: 'Helps with things' }] },
    });
  });

  it('withholds a stored name or description that the current policy blocks, row by row', async () => {
    const user = await createUser();
    const clean = await createAgentFor(user, { name: 'Clean' });
    const legacyName = await createAgentFor(user, { name: 'Bot sk-private-token' });
    const legacyDescription = await createAgentFor(user, {
      description: 'Uses sk-private-token',
    });
    for (const agent of [clean, legacyName, legacyDescription]) {
      await grant(user, agent, PermissionBits.VIEW);
    }
    const filters = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
    } as FiltersConfig;
    const instructionsOnly = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'], fields: ['instructions'] } },
    } as FiltersConfig;

    const result = await listBuilderAgents(user, {}, deps, undefined, filters);
    const scoped = await listBuilderAgents(user, {}, deps, undefined, instructionsOnly);

    const withheld = { name: '', description: '', blocked_content: true };
    expect(result.ok && result.value.agents).toEqual([
      { id: legacyDescription.id, ...withheld },
      { id: legacyName.id, ...withheld },
      { id: clean.id, name: 'Clean', description: 'Helps with things' },
    ]);
    expect(JSON.stringify(result)).not.toContain('sk-private-token');
    expect(scoped.ok && scoped.value.agents.map((agent) => agent.name)).toEqual([
      'Agent',
      'Bot sk-private-token',
      'Clean',
    ]);
  });

  it('gives the same search result whether or not the blocked text matches', async () => {
    const user = await createUser();
    const blocked = await createAgentFor(user, { description: 'Uses sk-private-token-5827' });
    await grant(user, blocked, PermissionBits.VIEW);
    const filters = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
    } as FiltersConfig;

    const hit = await listBuilderAgents(user, { search: '5827' }, deps, undefined, filters);
    const miss = await listBuilderAgents(user, { search: '5837' }, deps, undefined, filters);
    const unfiltered = await listBuilderAgents(user, {}, deps, undefined, filters);

    expect(hit).toEqual({ ok: true, value: { agents: [] } });
    expect(hit).toEqual(miss);
    expect(unfiltered.ok && unfiltered.value.agents).toEqual([
      { id: blocked.id, name: '', description: '', blocked_content: true },
    ]);
  });

  it('gives no cursor signal when only blocked rows match the search', async () => {
    const user = await createUser();
    for (const description of ['Uses sk-private-token-7491', 'Also sk-private-token-7491']) {
      await grant(user, await createAgentFor(user, { description }), PermissionBits.VIEW);
    }
    const visible = await createAgentFor(user, { name: 'Shared', description: '7491 and 7492' });
    await grant(user, visible, PermissionBits.VIEW);
    const filters = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
    } as FiltersConfig;
    const walk = async (search: string, limit?: number) => {
      const pages: unknown[] = [];
      let cursor: string | undefined;
      do {
        const result = await listBuilderAgents(
          user,
          { search, limit, cursor },
          deps,
          undefined,
          filters,
        );
        pages.push(result);
        cursor = result.ok ? result.value.next_cursor : undefined;
      } while (cursor && pages.length < 10);
      return pages;
    };

    for (const limit of [undefined, 1, 2]) {
      const hit = await walk('7491', limit);
      const miss = await walk('7492', limit);

      expect(hit).toEqual(miss);
      expect(JSON.stringify(hit)).not.toContain('sk-private-token');
    }
  });

  it('advances the cursor past blocked rows a search leaves out', async () => {
    const user = await createUser();
    const visible = await createAgentFor(user, { name: 'Match clean' });
    const blocked = await createAgentFor(user, { name: 'Match sk-private-token' });
    await grant(user, visible, PermissionBits.VIEW);
    await grant(user, blocked, PermissionBits.VIEW);
    const filters = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
    } as FiltersConfig;

    const first = await listBuilderAgents(
      user,
      { search: 'Match', limit: 1 },
      deps,
      undefined,
      filters,
    );
    const cursor = first.ok ? first.value.next_cursor : undefined;
    const second = await listBuilderAgents(
      user,
      { search: 'Match', limit: 1, cursor },
      deps,
      undefined,
      filters,
    );

    expect(first).toEqual({ ok: true, value: { agents: [], next_cursor: expect.any(String) } });
    expect(second.ok && second.value.agents.map((agent) => agent.id)).toEqual([visible.id]);
  });

  it('runs one listing query per search page, however many blocked rows match', async () => {
    const user = await createUser();
    const author = new mongoose.Types.ObjectId(user.id);
    const visible = await createAgentFor(user, { name: 'Shared', description: '5827 and 5837' });
    await grant(user, visible, PermissionBits.VIEW);
    const blocked = await mongoose.models.Agent.insertMany(
      Array.from({ length: 128 }, (_, index) => ({
        id: `agent_${new mongoose.Types.ObjectId().toString()}`,
        name: `Blocked ${index}`,
        description: 'Uses sk-private-token-5827',
        provider: 'openai',
        model: 'gpt-4o',
        author,
      })),
    );
    await mongoose.models.AclEntry.insertMany(
      blocked.map((agent) => ({
        principalType: PrincipalType.USER,
        principalId: author,
        principalModel: PrincipalModel.USER,
        resourceType: ResourceType.AGENT,
        resourceId: agent._id,
        permBits: PermissionBits.VIEW,
        grantedBy: author,
      })),
    );
    const filters = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
    } as FiltersConfig;
    const listing = jest.spyOn(deps, 'getListAgentsByAccess');
    const queries: string[] = [];
    /** Reads only: writes still settling from earlier tests would otherwise be counted. */
    const READS = new Set(['find', 'findOne', 'aggregate', 'countDocuments']);
    mongoose.set('debug', (collection: string, method: string) => {
      if (collection === 'agents' && READS.has(method)) {
        queries.push(method);
      }
    });
    const count = async (search: string) => {
      queries.length = 0;
      listing.mockClear();
      const result = await listBuilderAgents(user, { search, limit: 1 }, deps, undefined, filters);
      expect(JSON.stringify(result)).not.toContain('sk-private-token');
      return { calls: listing.mock.calls.length, queries: [...queries] };
    };

    try {
      const hit = await count('5827');
      const miss = await count('5837');

      expect(hit.calls).toBe(1);
      expect(hit.queries).toEqual(['find']);
      expect(hit).toEqual(miss);
    } finally {
      mongoose.set('debug', false);
      listing.mockRestore();
    }
  });

  it('matches search against name and description', async () => {
    const user = await createUser();
    const billing = await createAgentFor(user, { name: 'Billing', description: 'Invoices' });
    const support = await createAgentFor(user, { name: 'Helper', description: 'Support desk' });
    await createAgentFor(user, { name: 'Other', description: 'Nothing' });
    await grant(user, billing, EDIT);
    await grant(user, support, EDIT);
    await createAgentFor(user, { name: 'Unshared billing' });

    const byName = await listBuilderAgents(user, { search: 'bill' }, deps);
    const byDescription = await listBuilderAgents(user, { search: 'SUPPORT' }, deps);
    const regexChars = await listBuilderAgents(user, { search: '.*' }, deps);

    expect(byName.ok && byName.value.agents.map((a) => a.id)).toEqual([billing.id]);
    expect(byDescription.ok && byDescription.value.agents.map((a) => a.id)).toEqual([support.id]);
    expect(regexChars.ok && regexChars.value.agents).toEqual([]);
  });

  it('pages with limit and next_cursor', async () => {
    const user = await createUser();
    for (let i = 0; i < 3; i++) {
      await grant(user, await createAgentFor(user, { name: `Agent ${i}` }), EDIT);
    }

    const first = await listBuilderAgents(user, { limit: 2 }, deps);
    expect(first.ok && first.value.agents).toHaveLength(2);
    const cursor = first.ok ? first.value.next_cursor : undefined;
    expect(cursor).toEqual(expect.any(String));

    const second = await listBuilderAgents(user, { limit: 2, cursor }, deps);
    expect(second.ok && second.value.agents).toHaveLength(1);
    expect(second.ok && second.value.next_cursor).toBeUndefined();
  });

  it('uses the configured default page size and caps a larger request at maxLimit', async () => {
    const user = await createUser();
    for (let i = 0; i < 4; i++) {
      await grant(user, await createAgentFor(user, { name: `Agent ${i}` }), EDIT);
    }
    const limits = { defaultLimit: 2, maxLimit: 3 };

    const byDefault = await listBuilderAgents(user, {}, deps, limits);
    expect(byDefault.ok && byDefault.value.agents).toHaveLength(2);
    const capped = await listBuilderAgents(user, { limit: 10 }, deps, limits);
    expect(capped.ok && capped.value.agents).toHaveLength(3);
  });

  it('returns invalid_cursor for a cursor it cannot read', async () => {
    const user = await createUser();
    await grant(user, await createAgentFor(user), EDIT);

    const result = await listBuilderAgents(user, { cursor: 'not-a-cursor' }, deps);

    expect(result).toEqual({ ok: false, error: { code: 'invalid_cursor' } });
  });

  it('reads only the VIEW ACL set for a page', async () => {
    const user = await createUser();
    const agent = await createAgentFor(user);
    await grant(user, agent, EDIT);
    const findAccessibleResources = jest.fn(deps.findAccessibleResources);

    const result = await listBuilderAgents(user, {}, { ...deps, findAccessibleResources });

    expect(result.ok && result.value.agents.map((a) => a.id)).toEqual([agent.id]);
    expect(findAccessibleResources).toHaveBeenCalledTimes(1);
    expect(findAccessibleResources).toHaveBeenCalledWith(
      expect.objectContaining({ requiredPermissions: PermissionBits.VIEW }),
    );
  });

  it('lists every agent for a user with the manage-agents capability', async () => {
    const owner = await createUser();
    const admin = await createUser(SystemRoles.ADMIN);
    const agent = await createAgentFor(owner);

    const result = await listBuilderAgents(admin, {}, deps);

    expect(result.ok && result.value.agents.map((a) => a.id)).toEqual([agent.id]);
  });
});

describe('getBuilderAgent', () => {
  it('returns the editor view for EDIT, without heavy fields by default', async () => {
    const user = await createUser();
    const agent = await createAgentFor(user);
    await grant(user, agent, EDIT);

    const result = await getBuilderAgent(user, { id: agent.id }, deps);

    expect(result).toEqual({
      ok: true,
      value: {
        id: agent.id,
        name: 'Agent',
        description: 'Helps with things',
        provider: 'openai',
        model: 'gpt-4o',
        instructions_source: 'inline',
      },
    });
  });

  it('adds instructions and tools only when include names them', async () => {
    const user = await createUser();
    const agent = await createAgentFor(user);
    await grant(user, agent, EDIT);

    const instructions = await getBuilderAgent(
      user,
      { id: agent.id, include: ['instructions'] },
      deps,
    );
    const both = await getBuilderAgent(
      user,
      { id: agent.id, include: ['instructions', 'tools'] },
      deps,
    );

    expect(instructions.ok && instructions.value).toMatchObject({ instructions: 'Be brief.' });
    expect(instructions.ok && 'tools' in instructions.value).toBe(false);
    expect(both.ok && both.value).toMatchObject({
      instructions: 'Be brief.',
      tools: ['web_search'],
    });
  });

  it('refuses stored inline instructions that the current instruction policy blocks', async () => {
    const user = await createUser();
    const agent = await createAgentFor(user, { instructions: 'Use sk-private-token here' });
    await grant(user, agent, EDIT);
    const filters = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
    } as FiltersConfig;

    const blocked = await getBuilderAgent(
      user,
      { id: agent.id, include: ['instructions'] },
      deps,
      filters,
    );
    const withoutText = await getBuilderAgent(user, { id: agent.id }, deps, filters);
    const unfiltered = await getBuilderAgent(
      user,
      { id: agent.id, include: ['instructions'] },
      deps,
    );

    expect(blocked).toEqual({ ok: false, error: { code: 'blocked_content' } });
    expect(withoutText.ok && withoutText.value).toMatchObject({ instructions_source: 'inline' });
    expect(unfiltered.ok && unfiltered.value).toMatchObject({
      instructions: 'Use sk-private-token here',
    });
  });

  it('refuses a stored name or description that the current policy blocks', async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const named = await createAgentFor(owner, { name: 'Bot sk-private-token' });
    const described = await createAgentFor(owner, { description: 'Uses sk-private-token' });
    await grant(owner, named, EDIT);
    await grant(viewer, described, PermissionBits.VIEW);
    const filters = {
      agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } },
    } as FiltersConfig;

    const editor = await getBuilderAgent(owner, { id: named.id }, deps, filters);
    const view = await getBuilderAgent(viewer, { id: described.id }, deps, filters);
    const unfiltered = await getBuilderAgent(viewer, { id: described.id }, deps);

    expect(editor).toEqual({ ok: false, error: { code: 'blocked_content' } });
    expect(view).toEqual({ ok: false, error: { code: 'blocked_content' } });
    expect(unfiltered.ok && unfiltered.value).toMatchObject({
      description: 'Uses sk-private-token',
    });
  });

  it('returns only the summary for VIEW, whatever include says', async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const agent = await createAgentFor(owner);
    await grant(viewer, agent, PermissionBits.VIEW);

    const result = await getBuilderAgent(
      viewer,
      { id: agent.id, include: ['instructions', 'tools'] },
      deps,
    );

    expect(result).toEqual({
      ok: true,
      value: { id: agent.id, name: 'Agent', description: 'Helps with things' },
    });
  });

  it('marks linked instructions and sends no instruction text', async () => {
    const user = await createUser();
    const agent = await createAgentFor(user, {
      instructions: 'stale inline copy',
      instructionsPrompt: {
        source: 'native',
        groupId: new mongoose.Types.ObjectId().toString(),
        selection: { type: 'production' },
      },
    } as Partial<IAgent>);
    await grant(user, agent, EDIT);

    const result = await getBuilderAgent(user, { id: agent.id, include: ['instructions'] }, deps);

    expect(result.ok && result.value).toMatchObject({ instructions_source: 'linked' });
    expect(result.ok && 'instructions' in result.value).toBe(false);
  });

  it('reports a stored link that is not valid as inline, like the run does', async () => {
    const user = await createUser();
    const agent = await createAgentFor(user, { instructions: 'inline text' });
    await grant(user, agent, EDIT);
    const getAgent = async (agentId: string) => {
      const stored = await deps.getAgent(agentId);
      return stored && { ...stored, instructionsPrompt: { source: 'native' } as never };
    };

    const result = await getBuilderAgent(
      user,
      { id: agent.id, include: ['instructions'] },
      { ...deps, getAgent },
    );

    expect(result.ok && result.value).toMatchObject({
      instructions_source: 'inline',
      instructions: 'inline text',
    });
  });

  it('tells not_found from forbidden', async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const agent = await createAgentFor(owner);

    await expect(getBuilderAgent(stranger, { id: 'agent_missing' }, deps)).resolves.toEqual({
      ok: false,
      error: { code: 'not_found' },
    });
    await expect(getBuilderAgent(stranger, { id: agent.id }, deps)).resolves.toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('returns the editor view through the manage-agents capability', async () => {
    const owner = await createUser();
    const admin = await createUser(SystemRoles.ADMIN);
    const agent = await createAgentFor(owner);

    const result = await getBuilderAgent(admin, { id: agent.id, include: ['tools'] }, deps);

    expect(result.ok && result.value).toMatchObject({ provider: 'openai', tools: ['web_search'] });
  });

  it('loads the agent once when it falls back from EDIT to VIEW', async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const agent = await createAgentFor(owner);
    await grant(viewer, agent, PermissionBits.VIEW);
    const getAgent = jest.fn(deps.getAgent);

    await getBuilderAgent(viewer, { id: agent.id }, { ...deps, getAgent });

    expect(getAgent).toHaveBeenCalledTimes(1);
  });

  it('runs the EDIT and VIEW ACL checks together for a view-only user', async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const agent = await createAgentFor(owner);
    await grant(viewer, agent, PermissionBits.VIEW);
    let started = 0;
    const startedWhenSettled: number[] = [];
    const checkPermission: typeof deps.checkPermission = async (params) => {
      started++;
      await new Promise((resolve) => setImmediate(resolve));
      startedWhenSettled.push(started);
      return deps.checkPermission(params);
    };

    const result = await getBuilderAgent(viewer, { id: agent.id }, { ...deps, checkPermission });

    expect(result.ok).toBe(true);
    expect(startedWhenSettled).toEqual([2, 2]);
  });
});

describe('registerAgentBuilderTools', () => {
  it('registers the read tools as direct-only definitions and reports their names', () => {
    const toolRegistry: LCToolRegistry = new Map();
    const result = registerAgentBuilderTools({ toolRegistry, toolDefinitions: [] });

    expect(result.toolNames).toEqual([LIST_AGENTS_TOOL_NAME, GET_AGENT_TOOL_NAME]);
    expect(result.toolDefinitions.map((def) => def.name)).toEqual(result.toolNames);
    for (const def of result.toolDefinitions) {
      expect(def.allowed_callers).toEqual(['direct']);
      expect(toolRegistry.get(def.name)).toBe(def);
    }
  });

  it('leaves a name that another registration already took', () => {
    const existing: LCTool = { name: LIST_AGENTS_TOOL_NAME, description: 'other' };
    const result = registerAgentBuilderTools({ toolDefinitions: [existing] });

    expect(result.toolDefinitions.filter((def) => def.name === LIST_AGENTS_TOOL_NAME)).toEqual([
      existing,
    ]);
    /** Marker-keyed tool_options must not resolve onto the other tool. */
    expect(result.toolNames).toEqual([GET_AGENT_TOOL_NAME]);
  });

  it('allows both read tools, and only them, under a scheduled-run grant', () => {
    expect([...AGENT_BUILDER_READ_TOOL_NAMES]).toEqual([
      LIST_AGENTS_TOOL_NAME,
      GET_AGENT_TOOL_NAME,
    ]);
  });
});

describe('resolveAgentBuilderLimits', () => {
  it('keeps the schema defaults when the block is absent', () => {
    expect(resolveAgentBuilderLimits()).toEqual({ defaultLimit: 20, maxLimit: 50 });
    expect(resolveAgentBuilderLimits({})).toEqual({ defaultLimit: 20, maxLimit: 50 });
    expect(resolveAgentBuilderLimits({ list: { maxLimit: 10 } } as never)).toEqual({
      defaultLimit: 10,
      maxLimit: 10,
    });
  });

  it('applies the configured values to the tool schema and its description', () => {
    const config = { list: { defaultLimit: 5, maxLimit: 10 } };
    expect(resolveAgentBuilderLimits(config)).toEqual({ defaultLimit: 5, maxLimit: 10 });

    const { toolDefinitions } = registerAgentBuilderTools({ toolDefinitions: [], config });
    const list = toolDefinitions.find((def) => def.name === LIST_AGENTS_TOOL_NAME);
    const limit = (list?.parameters as { properties: Record<string, Record<string, unknown>> })
      .properties.limit;
    expect(limit.maximum).toBe(10);
    expect(limit.description).toBe('Page size, default 5.');
  });
});

describe('resolveAgentBuilderTools', () => {
  const marker = AgentCapabilities.agent_builder;
  const tools = ['web_search', marker, 'calculator'];

  function resolve({ capability = true, canUse = true }) {
    const checkCapability = jest.fn(() => capability);
    const canUseTool = jest.fn(() => canUse);
    const filter = jest.fn((tool: string) => tool !== 'calculator');
    const result = resolveAgentBuilderTools({ tools, checkCapability, canUseTool, filter });
    return { result, checkCapability, canUseTool, filter };
  }

  it('keeps the marker in order when the capability is on and the role may use it', () => {
    const { result, checkCapability, filter } = resolve({});

    expect(result).toEqual({ tools: ['web_search', marker], agentBuilderEnabled: true });
    expect(checkCapability).toHaveBeenCalledWith(marker);
    expect(filter.mock.calls.map(([tool]) => tool)).toEqual(['web_search', 'calculator']);
  });

  it('drops the marker without a role check when the capability is off', () => {
    const { result, canUseTool } = resolve({ capability: false });

    expect(result).toEqual({ tools: ['web_search'], agentBuilderEnabled: false });
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('drops the marker when the role may not use it', () => {
    const { result } = resolve({ canUse: false });

    expect(result).toEqual({ tools: ['web_search'], agentBuilderEnabled: false });
  });

  it('checks no capability for an agent without the marker or without tools', () => {
    const checkCapability = jest.fn(() => true);
    const args = { checkCapability, canUseTool: () => true, filter: () => true };

    expect(resolveAgentBuilderTools({ ...args, tools: ['web_search'] })).toEqual({
      tools: ['web_search'],
      agentBuilderEnabled: false,
    });
    expect(resolveAgentBuilderTools({ ...args, tools: undefined })).toEqual({
      tools: undefined,
      agentBuilderEnabled: false,
    });
    expect(checkCapability).not.toHaveBeenCalled();
  });
});

describe('agent_builder deferral', () => {
  function initialize(toolOptions?: Record<string, { defer_loading?: boolean }>) {
    const toolRegistry: LCToolRegistry = new Map();
    const registered = registerAgentBuilderTools({ toolRegistry, toolDefinitions: [] });
    return applyDeferredToolLoading({
      toolDefinitions: registered.toolDefinitions,
      toolRegistry,
      toolOptions,
      capabilityToolNames: new Map([[AgentCapabilities.agent_builder, registered.toolNames]]),
    });
  }

  it('defers the marker tools behind tool_search when the marker opts in', () => {
    const result = initialize({ [AgentCapabilities.agent_builder]: { defer_loading: true } });

    expect(result.hasDeferredTools).toBe(true);
    const byName = new Map(result.toolDefinitions.map((def) => [def.name, def]));
    expect(byName.get(LIST_AGENTS_TOOL_NAME)?.defer_loading).toBe(true);
    expect(byName.get(GET_AGENT_TOOL_NAME)?.defer_loading).toBe(true);
    expect(byName.has('tool_search')).toBe(true);
  });

  it('keeps the marker tools bound without the opt-in', () => {
    const result = initialize(undefined);

    expect(result.hasDeferredTools).toBe(false);
    expect(result.toolDefinitions.some((def) => def.defer_loading === true)).toBe(false);
    expect(result.toolDefinitions.some((def) => def.name === 'tool_search')).toBe(false);
  });
});

describe('agent builder runtime tools', () => {
  it('returns JSON results and only error codes to the model', async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const agent = await createAgentFor(owner);

    const getTool = createAgentBuilderTool({ toolName: GET_AGENT_TOOL_NAME, user: stranger, deps });
    const output = await getTool?.invoke({ id: agent.id });

    expect(JSON.parse(String(output))).toEqual({ error: { code: 'forbidden' } });
  });

  it('maps an outage to unavailable without the error text', async () => {
    const user = await createUser();
    const failing: AgentBuilderDeps = {
      ...deps,
      findAccessibleResources: () => Promise.reject(new Error('mongo at 10.0.0.1 refused')),
    };

    const listTool = createAgentBuilderTool({
      toolName: LIST_AGENTS_TOOL_NAME,
      user,
      deps: failing,
    });
    const output = String(await listTool?.invoke({}));

    expect(JSON.parse(output)).toEqual({ error: { code: 'unavailable' } });
    expect(output).not.toContain('10.0.0.1');
  });

  describe('buildAgentBuilderTool', () => {
    const registry = (): LCToolRegistry => {
      const toolRegistry: LCToolRegistry = new Map();
      registerAgentBuilderTools({ toolRegistry, toolDefinitions: [] });
      return toolRegistry;
    };
    const roleWith = (agents: boolean) => async () =>
      ({ permissions: { AGENTS: { USE: agents } } }) as never;

    async function build(overrides: {
      toolRegistry?: LCToolRegistry;
      capability?: boolean;
      agentsUse?: boolean;
    }) {
      const user = await createUser();
      return buildAgentBuilderTool({
        toolName: LIST_AGENTS_TOOL_NAME,
        req: { user: { ...user, _id: user.id } as unknown as IUser } as ServerRequest,
        toolRegistry: 'toolRegistry' in overrides ? overrides.toolRegistry : registry(),
        capabilityEnabled: async () => overrides.capability ?? true,
        getRoleByName: roleWith(overrides.agentsUse ?? true),
        deps,
      });
    }

    it('builds the tool when it is registered, enabled and allowed', async () => {
      await expect(build({})).resolves.toMatchObject({ name: LIST_AGENTS_TOOL_NAME });
    });

    it('returns null when the run did not register the tool', async () => {
      await expect(build({ toolRegistry: new Map() })).resolves.toBeNull();
    });

    it('returns null when another tool holds the name in the registry', async () => {
      const toolRegistry: LCToolRegistry = new Map([
        [LIST_AGENTS_TOOL_NAME, { name: LIST_AGENTS_TOOL_NAME, description: 'other' }],
      ]);
      await expect(build({ toolRegistry })).resolves.toBeNull();
    });

    it('returns null when the capability is off', async () => {
      await expect(build({ capability: false })).resolves.toBeNull();
    });

    it('returns null when the role lacks AGENTS USE', async () => {
      await expect(build({ agentsUse: false })).resolves.toBeNull();
    });
  });

  describe('createAgentBuilderToolResolver', () => {
    function createResolver(capability = true) {
      const checkCapability = jest.fn(async () => capability);
      const resolveTool = createAgentBuilderToolResolver({
        getAgent: (filter) => deps.getAgent(filter.id),
        hasCapability: deps.hasCapability,
        checkPermission: deps.checkPermission,
        findAccessibleResources: deps.findAccessibleResources,
        getListAgentsByAccess: deps.getListAgentsByAccess,
        getRoleByName: async () => ({ permissions: { AGENTS: { USE: true } } }) as never,
        checkCapability,
      });
      return { resolveTool, checkCapability };
    }

    async function requestFor(config?: ServerRequest['config']): Promise<ServerRequest> {
      const user = await createUser();
      return { user: { ...user, _id: user.id } as unknown as IUser, config } as ServerRequest;
    }

    const registry = (): LCToolRegistry => {
      const toolRegistry: LCToolRegistry = new Map();
      registerAgentBuilderTools({ toolRegistry, toolDefinitions: [] });
      return toolRegistry;
    };

    it('returns null for a name that is not a builder tool', async () => {
      const { resolveTool } = createResolver();

      expect(resolveTool({ tool: 'web_search', req: await requestFor() })).toBeNull();
    });

    it('builds a builder tool that reads through the injected methods', async () => {
      const { resolveTool, checkCapability } = createResolver();
      const req = await requestFor();
      const owner = { id: req.user?.id ?? '', role: SystemRoles.USER };
      const agent = await createAgentFor(owner);
      await grant(owner, agent, EDIT);

      const factory = resolveTool({ tool: GET_AGENT_TOOL_NAME, req, toolRegistry: registry() });
      const built = await factory?.();
      const output = JSON.parse(String(await built?.invoke({ id: agent.id })));

      expect(checkCapability).toHaveBeenCalledWith(req, AgentCapabilities.agent_builder);
      expect(output).toMatchObject({ id: agent.id, instructions_source: 'inline' });
    });

    it('builds nothing when the capability is off or the request has no user', async () => {
      const { resolveTool } = createResolver(false);
      const factory = resolveTool({
        tool: LIST_AGENTS_TOOL_NAME,
        req: await requestFor(),
        toolRegistry: registry(),
      });
      await expect(factory?.()).resolves.toBeNull();

      const noRequest = createResolver().resolveTool({
        tool: LIST_AGENTS_TOOL_NAME,
        toolRegistry: registry(),
      });
      await expect(noRequest?.()).resolves.toBeNull();
    });

    it("falls through for a name whose registry entry is another tool's", async () => {
      const { resolveTool } = createResolver();
      const toolRegistry: LCToolRegistry = new Map([
        [LIST_AGENTS_TOOL_NAME, { name: LIST_AGENTS_TOOL_NAME, description: 'other' }],
      ]);

      expect(
        resolveTool({ tool: LIST_AGENTS_TOOL_NAME, req: await requestFor(), toolRegistry }),
      ).toBeNull();
      expect(resolveTool({ tool: LIST_AGENTS_TOOL_NAME, req: await requestFor() })).toBeNull();
    });

    it('applies the request filters to instructions before the model sees them', async () => {
      const { resolveTool } = createResolver();
      const req = await requestFor({
        filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
      } as ServerRequest['config']);
      const owner = { id: req.user?.id ?? '', role: SystemRoles.USER };
      const agent = await createAgentFor(owner, { instructions: 'Use sk-private-token here' });
      await grant(owner, agent, EDIT);

      const factory = resolveTool({ tool: GET_AGENT_TOOL_NAME, req, toolRegistry: registry() });
      const built = await factory?.();
      const output = String(await built?.invoke({ id: agent.id, include: ['instructions'] }));

      expect(JSON.parse(output)).toEqual({ error: { code: 'blocked_content' } });
      expect(output).not.toContain('sk-private-token');
    });

    it('applies the request filters to listed names before the model sees them', async () => {
      const { resolveTool } = createResolver();
      const req = await requestFor({
        filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
      } as ServerRequest['config']);
      const owner = { id: req.user?.id ?? '', role: SystemRoles.USER };
      const agent = await createAgentFor(owner, { name: 'Bot sk-private-token' });
      await grant(owner, agent, PermissionBits.VIEW);

      const factory = resolveTool({ tool: LIST_AGENTS_TOOL_NAME, req, toolRegistry: registry() });
      const built = await factory?.();
      const output = String(await built?.invoke({}));

      expect(JSON.parse(output)).toEqual({
        agents: [{ id: agent.id, name: '', description: '', blocked_content: true }],
      });
      expect(output).not.toContain('sk-private-token');
    });

    it('validates the page size against the request config', async () => {
      const { resolveTool } = createResolver();
      const req = await requestFor({
        endpoints: { agents: { builder: { list: { defaultLimit: 1, maxLimit: 2 } } } },
      } as ServerRequest['config']);

      const factory = resolveTool({ tool: LIST_AGENTS_TOOL_NAME, req, toolRegistry: registry() });
      const built = await factory?.();

      await expect(built?.invoke({ limit: 3 })).rejects.toThrow();
      await expect(built?.invoke({ limit: 2 })).resolves.toEqual(expect.any(String));
    });
  });
});
