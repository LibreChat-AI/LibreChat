import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import {
  SystemRoles,
  ResourceType,
  PrincipalType,
  PermissionBits,
  PrincipalModel,
  Constants,
  AgentCapabilities,
  CREATE_AGENT_TOOL_NAME,
  UPDATE_AGENT_TOOL_NAME,
} from 'librechat-data-provider';
import type { AgentBuilderField, TEndpointsConfig, TModelsConfig } from 'librechat-data-provider';
import type { AllMethods, AppConfig, IAgent, IUser } from '@librechat/data-schemas';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { FiltersConfig } from 'librechat-data-provider';
import type { Types } from 'mongoose';
import type {
  AgentBuilderUser,
  AgentBuilderDeps,
  AgentBuilderAgent,
  AgentBuilderWriteInput,
  AgentBuilderRequestWriteDeps,
} from './builder';
import type { UpdatableAgent, UpdateAgentDeps, UpdateAgentResult } from './updates';
import type { CreateAgentDeps, CreateAgentResult } from './creates';
import type { AuthorizedAgent } from './access';
import type { ServerRequest } from '~/types';
import {
  getBuilderAgent,
  listBuilderAgents,
  getAgentProviders,
  listBuilderModels,
  createBuilderAgent,
  updateBuilderAgent,
  GET_AGENT_TOOL_NAME,
  createAgentModelLookup,
  LIST_AGENTS_TOOL_NAME,
  LIST_MODELS_TOOL_NAME,
  buildAgentBuilderTool,
  createAgentBuilderTool,
  resolveAgentBuilderTools,
  registerAgentBuilderTools,
  resolveAgentBuilderLimits,
  AGENT_BUILDER_READ_TOOL_NAMES,
  createAgentBuilderToolResolver,
  resolveAgentBuilderWrites,
  formatAgentBuilderResult,
  removeAgentBuilderTools,
  resolveAgentBuilderRunApproval,
  getAgentBuilderApprovalAsks,
  resolveAgentBuilderAllowAlwaysPolicy,
  getAgentBuilderWriteApproval,
  AGENT_BUILDER_WRITE_TOOL_NAMES,
  getAgentBuilderToolDefinitions,
} from './builder';
import { markToolApprovalAllowAlways, recordToolApprovalAllows } from './hitl/allow';
import { buildToolApprovalPayload } from './hitl/__fixtures__/approval';
import { generateCapabilityCheck } from '~/middleware/capabilities';
import { AccessControlService } from '~/acl/accessControlService';
import { updateAgent, toUpdatableAgent } from './updates';
import { createAgent, toCreatedAgent } from './creates';
import { applyDeferredToolLoading } from './deferral';
import { filterAttachableTools } from './attachable';
import { validateAgentModel } from './validation';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

type AgentRecord = IAgent & { _id: Types.ObjectId };

/** What the agent panel offers in these tests: `gpt-4o` on `openAI`. */
const offeredModels = async (provider: string) => (provider === 'openAI' ? ['gpt-4o'] : null);
const offeredProviders = async () => ['openAI'];
/** The loaders `createAgentModelLookup` reads, offering the same set as `offeredModels`. */
const modelLookupDeps = {
  getEndpointsConfig: async (): Promise<TEndpointsConfig> => ({
    openAI: { order: 0 },
    agents: { order: 1 },
  }),
  getEndpointModels: async () => ({ openAI: ['gpt-4o'] }) as TModelsConfig,
};

let mongoServer: MongoMemoryServer;
let methods: AllMethods;
let deps: AgentBuilderDeps<AgentBuilderUser>;
let acl: AccessControlService;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  acl = new AccessControlService(mongoose);
  const { hasCapability } = generateCapabilityCheck({
    getUserPrincipals: methods.getUserPrincipals,
    hasCapabilityForPrincipals: methods.hasCapabilityForPrincipals,
  });
  deps = {
    getAgent: (agentId) => methods.getAgent({ id: agentId }).then(toUpdatableAgent),
    hasCapability: (user, capability) =>
      hasCapability({ id: user.id, role: user.role ?? '', tenantId: user.tenantId }, capability),
    checkPermission: (params) => acl.checkPermission(params),
    findAccessibleResources: (params) => acl.findAccessibleResources(params),
    getListAgentsByAccess: (params) => methods.getListAgentsByAccess(params),
    createAgent: () => Promise.reject(new Error('createAgent is bound per user')),
    getAgentModels: offeredModels,
    getAgentProviders: offeredProviders,
    updateAgent: () => Promise.reject(new Error('updateAgent is bound per user')),
    filterTools: (tools) => filterAttachableTools(tools, createAgentDeps()),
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

/**
 * Gives each agent its own `updatedAt`, a second apart in the order given, on the collection so
 * Mongoose's timestamps leave it as set. Lists put the newest first, and agents saved in the same
 * millisecond tie there and fall back to `_id` ascending, which reverses them.
 */
async function stagger(agents: AgentRecord[]) {
  await Promise.all(
    agents.map((agent, index) =>
      mongoose.models.Agent.collection.updateOne(
        { _id: agent._id },
        { $set: { updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)) } },
      ),
    ),
  );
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

const CREATE_FIELDS: AgentBuilderField[] = ['name', 'description', 'provider', 'model', 'tools'];
const ALL_FIELDS: AgentBuilderField[] = [...CREATE_FIELDS, 'instructions'];

/** The panel's create collaborators over the test database; only the CJS tool filter is a stand-in. */
function createAgentDeps(): CreateAgentDeps {
  return {
    createAgent: (agentData) => methods.createAgent(agentData).then(toCreatedAgent),
    getFiles: (filter, sort, select) =>
      methods.getFiles(
        filter,
        sort as Parameters<AllMethods['getFiles']>[1],
        select as Parameters<AllMethods['getFiles']>[2],
      ),
    pruneToolResourceFileIds: async () => 0,
    replaceSubagentGraphAgentId: (subagents) => subagents,
    classifyAgentReferences: async () => ({ missing: [], unauthorized: [] }),
    checkSubagentReferences: async () => null,
    instructionsPromptAccess: { validateLinkWrite: jest.fn().mockResolvedValue({ ok: true }) },
    getCachedTools: async () => ({ web_search: true, calculator: true }),
    resolveConfigServers: async () => undefined,
    /** Like the CJS helper: keeps known tools and system tools such as the builder marker. */
    filterAuthorizedTools: async ({ tools, availableTools }) =>
      tools.filter(
        (tool) => availableTools[tool] != null || tool === AgentCapabilities.agent_builder,
      ),
    grantPermission: (grant) =>
      acl.grantPermission({ ...grant, resourceId: new mongoose.Types.ObjectId(grant.resourceId) }),
  };
}

function createAs(user: AgentBuilderUser, config?: Partial<AppConfig>) {
  return (input: AgentBuilderWriteInput): Promise<CreateAgentResult> =>
    createAgent(input, {
      user: { ...user, role: user.role ?? SystemRoles.USER },
      config: config as AppConfig | undefined,
      deps: createAgentDeps(),
    });
}

/** The panel's update collaborators over the test database, with the same stand-ins. */
function updateAgentDeps(overrides: Partial<UpdateAgentDeps> = {}): UpdateAgentDeps {
  const { createAgent: _create, grantPermission: _grant, ...shared } = createAgentDeps();
  return {
    ...shared,
    updateAgent: (search, updateData, options) =>
      methods.updateAgent(search, updateData, options).then(toUpdatableAgent),
    instructionsPromptAccess: {
      validateLinkWrite: jest.fn().mockResolvedValue({ ok: true }),
      presentForEditor: async ({ agent }) => agent,
    },
    canUseMCPServers: async () => true,
    attachOwnerContacts: async () => undefined,
    ...overrides,
  };
}

/** `updateAgent` as the panel's PATCH route runs it for this user. */
function updateAs(
  user: AgentBuilderUser,
  config?: Partial<AppConfig>,
  overrides: Partial<UpdateAgentDeps> = {},
) {
  return (
    authorized: AuthorizedAgent<'EDIT', AgentBuilderAgent>,
    input: AgentBuilderWriteInput,
  ): Promise<UpdateAgentResult> =>
    updateAgent(authorized as AuthorizedAgent<'EDIT', UpdatableAgent>, input, {
      user: { ...user, role: user.role ?? SystemRoles.USER },
      config: config as AppConfig | undefined,
      deps: updateAgentDeps(overrides),
    });
}

const countAgents = () => mongoose.models.Agent.countDocuments();

const READ_TOOL_NAMES = [LIST_AGENTS_TOOL_NAME, GET_AGENT_TOOL_NAME, LIST_MODELS_TOOL_NAME];

/** Request-taking write deps for `buildAgentBuilderTool`; each test replaces what it runs. */
function requestDeps(overrides: Partial<AgentBuilderRequestWriteDeps> = {}) {
  const {
    createAgent: _create,
    updateAgent: _update,
    filterTools: _filter,
    getAgentModels: _models,
    getAgentProviders: _providers,
    ...reads
  } = deps;
  return {
    ...reads,
    ...modelLookupDeps,
    createAgent: () => Promise.reject(new Error('not offered')),
    updateAgent: () => Promise.reject(new Error('not offered')),
    getToolFilterDeps: () => createAgentDeps(),
    ...overrides,
  } satisfies Parameters<typeof buildAgentBuilderTool>[0]['deps'];
}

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
    await stagger([clean, legacyName, legacyDescription]);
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

  it('advances the cursor past blocked rows a search leaves out', async () => {
    const user = await createUser();
    const visible = await createAgentFor(user, { name: 'Match clean' });
    const blocked = await createAgentFor(user, { name: 'Match sk-private-token' });
    await stagger([visible, blocked]);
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

describe('createBuilderAgent', () => {
  const input = {
    name: 'Release notes',
    description: 'Drafts release notes',
    provider: 'openAI',
    model: 'gpt-4o',
    tools: ['web_search'],
  };

  it('creates the agent as the user, with owner grants and no other access', async () => {
    await methods.seedDefaultRoles();
    const user = await createUser();
    const other = await createUser();

    const result = await createBuilderAgent(input, CREATE_FIELDS, {
      getAgentModels: offeredModels,
      createAgent: createAs(user),
    });

    expect(result.ok).toBe(true);
    const value = result.ok ? result.value : null;
    expect(value).toEqual({ id: expect.stringMatching(/^agent_/), name: 'Release notes' });
    const saved = await methods.getAgent({ id: value?.id });
    expect(saved).toMatchObject({ ...input, author: new mongoose.Types.ObjectId(user.id) });

    const entries = await mongoose.models.AclEntry.find({ resourceId: saved?._id }).lean();
    expect(entries.map((entry) => [entry.principalId?.toString(), entry.resourceType])).toEqual(
      expect.arrayContaining([
        [user.id, ResourceType.AGENT],
        [user.id, ResourceType.REMOTE_AGENT],
      ]),
    );
    expect(entries.every((entry) => entry.principalId?.toString() === user.id)).toBe(true);

    await expect(getBuilderAgent(user, { id: value?.id ?? '' }, deps)).resolves.toMatchObject({
      ok: true,
      value: { provider: 'openAI', model: 'gpt-4o' },
    });
    await expect(getBuilderAgent(other, { id: value?.id ?? '' }, deps)).resolves.toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
    await expect(listBuilderAgents(other, {}, deps)).resolves.toEqual({
      ok: true,
      value: { agents: [] },
    });
  });

  it('treats a listed field sent as null as not sent', async () => {
    await methods.seedDefaultRoles();
    const user = await createUser();

    const result = await createBuilderAgent(
      { ...input, description: null, tools: null },
      CREATE_FIELDS,
      {
        getAgentModels: offeredModels,
        createAgent: createAs(user),
      },
    );

    expect(result.ok).toBe(true);
    const saved = await methods.getAgent({ id: result.ok ? result.value.id : '' });
    expect(saved?.tools ?? []).toEqual([]);
  });

  it('refuses null for a required field and for a field the admin did not list', async () => {
    const deps = { getAgentModels: offeredModels, createAgent: jest.fn() };

    await expect(
      createBuilderAgent({ ...input, model: null }, CREATE_FIELDS, deps),
    ).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_request', details: { fields: ['model'] } },
    });
    await expect(
      createBuilderAgent({ ...input, avatar: null }, CREATE_FIELDS, deps),
    ).resolves.toEqual({
      ok: false,
      error: { code: 'field_not_allowed', details: { fields: ['avatar'] } },
    });
    expect(deps.createAgent).not.toHaveBeenCalled();
  });

  it('refuses a field the admin did not list, naming it, and saves nothing', async () => {
    const user = await createUser();
    const fields: AgentBuilderField[] = ['name', 'provider', 'model'];

    const result = await createBuilderAgent({ ...input, instructions: 'Be brief.' }, fields, {
      getAgentModels: offeredModels,
      createAgent: createAs(user),
    });

    expect(result).toEqual({
      ok: false,
      error: {
        code: 'field_not_allowed',
        details: { fields: ['description', 'tools', 'instructions'] },
      },
    });
    expect(await countAgents()).toBe(0);
  });

  it('saves every listed field it was given', async () => {
    const user = await createUser();
    const withInstructions = { ...input, instructions: 'Be brief.' };

    const result = await createBuilderAgent(withInstructions, ALL_FIELDS, {
      getAgentModels: offeredModels,
      createAgent: createAs(user),
    });

    const saved = await methods.getAgent({ id: result.ok ? result.value.id : '' });
    expect(saved).toMatchObject(withInstructions);
  });

  it('refuses a key that is not an agent field at all', async () => {
    const user = await createUser();

    const result = await createBuilderAgent({ ...input, avatar: { filepath: 'x' } }, ALL_FIELDS, {
      getAgentModels: offeredModels,
      createAgent: createAs(user),
    });

    expect(result).toEqual({
      ok: false,
      error: { code: 'field_not_allowed', details: { fields: ['avatar'] } },
    });
  });

  it.each([
    ['the marker', AgentCapabilities.agent_builder],
    ['a builder tool', CREATE_AGENT_TOOL_NAME],
  ])('refuses to attach %s to the new agent', async (_label, tool) => {
    const user = await createUser();

    const result = await createBuilderAgent(
      { ...input, tools: ['web_search', tool] },
      CREATE_FIELDS,
      { getAgentModels: offeredModels, createAgent: createAs(user) },
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'agent_builder_not_allowed', details: { tools: [tool] } },
    });
    expect(await countAgents()).toBe(0);
  });

  it('names fields of the wrong type without echoing values', async () => {
    const user = await createUser();

    const result = await createBuilderAgent({ ...input, name: 42 }, CREATE_FIELDS, {
      getAgentModels: offeredModels,
      createAgent: createAs(user),
    });

    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid_request', details: { fields: ['name'] } },
    });
  });

  it('requires provider and model', async () => {
    const user = await createUser();

    const result = await createBuilderAgent({ name: 'No model' }, CREATE_FIELDS, {
      getAgentModels: offeredModels,
      createAgent: createAs(user),
    });

    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid_request', details: { fields: ['provider', 'model'] } },
    });
  });

  it('reports requested tools the user may not attach', async () => {
    const user = await createUser();

    const result = await createBuilderAgent(
      { ...input, tools: ['web_search', 'unknown_tool'] },
      CREATE_FIELDS,
      { getAgentModels: offeredModels, createAgent: createAs(user) },
    );

    expect(result).toMatchObject({ ok: true, value: { unavailable_tools: ['unknown_tool'] } });
    const saved = await methods.getAgent({ id: result.ok ? result.value.id : '' });
    expect(saved?.tools).toEqual(['web_search']);
  });

  it('maps a content filter refusal from createAgent to its code alone', async () => {
    const user = await createUser();
    const config = {
      filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
    } as Partial<AppConfig>;

    const result = await createBuilderAgent(
      { ...input, instructions: 'Use sk-private-token for requests' },
      ALL_FIELDS,
      { getAgentModels: offeredModels, createAgent: createAs(user, config) },
    );

    expect(result).toEqual({ ok: false, error: { code: 'content_filter_block' } });
    const output = formatAgentBuilderResult(result);
    expect(output).not.toContain('sk-private-token');
    expect(JSON.parse(output).error.details).toBeUndefined();
    expect(await countAgents()).toBe(0);
  });

  it('sends createAgent validation refusals as field names only', async () => {
    const result = await createBuilderAgent(input, CREATE_FIELDS, {
      getAgentModels: offeredModels,
      createAgent: async () => ({
        ok: false,
        error: {
          code: 'invalid_request',
          details: [{ code: 'custom', path: ['model'], message: 'secret detail', input: 'x' }],
        },
      }),
    });

    const output = formatAgentBuilderResult(result);
    expect(JSON.parse(output)).toEqual({
      error: { code: 'invalid_request', details: { fields: ['model'] } },
    });
  });
});

describe('create_agent model check', () => {
  const input = { name: 'Helper', provider: 'openAI', model: 'gpt-4o' };

  async function agentCount(user: AgentBuilderUser): Promise<number> {
    return mongoose.models.Agent.countDocuments({ author: user.id });
  }

  it('refuses a model the panel does not offer on the provider and saves nothing', async () => {
    await methods.seedDefaultRoles();
    const user = await createUser();

    const result = await createBuilderAgent({ ...input, model: 'gpt-5-turbo' }, CREATE_FIELDS, {
      getAgentModels: offeredModels,
      createAgent: createAs(user),
    });

    expect(result).toEqual({
      ok: false,
      error: { code: 'model_not_available', details: { fields: ['model'] } },
    });
    expect(await agentCount(user)).toBe(0);
  });

  it('refuses a provider agents may not use and saves nothing', async () => {
    await methods.seedDefaultRoles();
    const user = await createUser();

    const result = await createBuilderAgent(
      { ...input, provider: 'notAnEndpoint' },
      CREATE_FIELDS,
      { getAgentModels: offeredModels, createAgent: createAs(user) },
    );

    expect(result).toEqual({
      ok: false,
      error: { code: 'model_not_available', details: { fields: ['provider'] } },
    });
    expect(await agentCount(user)).toBe(0);
  });

  it('saves only agents that then pass the run-time model check', async () => {
    await methods.seedDefaultRoles();
    const user = await createUser();
    const { getAgentModels } = createAgentModelLookup(
      { config: {} } as ServerRequest,
      modelLookupDeps,
    );
    const create = (model: string) =>
      createBuilderAgent({ ...input, model }, CREATE_FIELDS, {
        getAgentModels,
        createAgent: createAs(user),
      });

    const guessed = await create('gpt-5-turbo');
    const offered = await create('gpt-4o');

    expect(guessed.ok).toBe(false);
    expect(offered.ok).toBe(true);
    const saved = await methods.getAgent({ id: offered.ok ? offered.value.id : '' });
    const logViolation = jest.fn();
    const validation = await validateAgentModel({
      req: {} as never,
      res: {} as never,
      agent: saved as never,
      getEndpointModels: () => modelLookupDeps.getEndpointModels(),
      logViolation,
    });
    expect(validation).toEqual({ isValid: true });
    expect(logViolation).not.toHaveBeenCalled();
  });
});

describe('getAgentProviders', () => {
  const endpoints = {
    openAI: { order: 0 },
    google: { order: 1 },
    assistants: { order: 2 },
    azureAssistants: { order: 3 },
    agents: { order: 4 },
    Ollama: { order: 5 },
  } as TEndpointsConfig;

  it('lists the panel endpoints without retired endpoints and agents', () => {
    expect(getAgentProviders(endpoints)).toEqual(['openAI', 'google', 'Ollama']);
  });

  it('keeps only allowedProviders when it is set', () => {
    expect(getAgentProviders(endpoints, ['Ollama', 'assistants'])).toEqual(['Ollama']);
  });

  it('lists nothing without an endpoints config', () => {
    expect(getAgentProviders(null)).toEqual([]);
  });
});

describe('createAgentModelLookup', () => {
  function lookup(config?: Partial<AppConfig>) {
    const getEndpointsConfig = jest.fn(
      async (): Promise<TEndpointsConfig> => ({ openAI: { order: 0 }, Ollama: { order: 1 } }),
    );
    const getEndpointModels = jest.fn(
      async (_req: ServerRequest, endpoint: string): Promise<TModelsConfig> =>
        endpoint === 'openAI' ? { openAI: ['gpt-4o'] } : { ollama: ['llama3'] },
    );
    const catalog = createAgentModelLookup({ config } as ServerRequest, {
      getEndpointsConfig,
      getEndpointModels,
    });
    return { ...catalog, getEndpointsConfig, getEndpointModels };
  }

  it('loads only the requested endpoint and reads its catalog entry', async () => {
    const { getAgentModels, getEndpointsConfig, getEndpointModels } = lookup();

    await expect(getAgentModels('openAI')).resolves.toEqual(['gpt-4o']);
    await expect(getAgentModels('Ollama')).resolves.toEqual(['llama3']);
    expect(getEndpointModels.mock.calls.map(([, endpoint]) => endpoint)).toEqual([
      'openAI',
      'Ollama',
    ]);
    expect(getEndpointsConfig).toHaveBeenCalledTimes(1);
  });

  it('returns null for a provider outside allowedProviders without loading its models', async () => {
    const config = { endpoints: { agents: { allowedProviders: ['Ollama'] } } } as never;
    const { getAgentModels, getEndpointModels } = lookup(config);

    await expect(getAgentModels('openAI')).resolves.toBeNull();
    expect(getEndpointModels).not.toHaveBeenCalled();
  });
});

describe('updateBuilderAgent', () => {
  const UPDATE_FIELDS: AgentBuilderField[] = ['name', 'description', 'tools'];
  const runningAgentId = 'agent_running';
  const linkedPrompt = () =>
    ({
      source: 'native',
      groupId: new mongoose.Types.ObjectId().toString(),
      selection: { type: 'production' },
    }) as IAgent['instructionsPrompt'];

  async function setup(fields: Partial<IAgent> = {}, permBits = EDIT) {
    const owner = await createUser();
    const user = await createUser();
    const agent = await createAgentFor(owner, fields);
    await grant(user, agent, permBits);
    const updateSpy = jest.fn(updateAs(user));
    const filterSpy = jest.fn(deps.filterTools);
    const writeDeps = { ...deps, updateAgent: updateSpy, filterTools: filterSpy };
    const run = (
      input: unknown,
      fieldList = UPDATE_FIELDS,
      context: { agentId?: string } = { agentId: runningAgentId },
    ) => updateBuilderAgent(user, input, fieldList, writeDeps, context.agentId);
    const stored = async () => methods.getAgent({ id: agent.id });
    return { owner, user, agent, run, stored, updateSpy, filterSpy };
  }

  it('saves the listed fields and tools as (stored ∪ add_tools) − remove_tools', async () => {
    const { agent, run, stored } = await setup({ tools: ['web_search', 'file_search'] });

    const result = await run({
      id: agent.id,
      description: 'Writes release notes',
      add_tools: ['calculator', 'web_search'],
      remove_tools: ['file_search'],
    });

    expect(result).toEqual({ ok: true, value: { id: agent.id, name: 'Agent' } });
    expect(await stored()).toMatchObject({
      description: 'Writes release notes',
      tools: ['web_search', 'calculator'],
      instructions: 'Be brief.',
    });
  });

  it('leaves the stored tools alone when the call changes no tool', async () => {
    const { agent, run, stored, updateSpy } = await setup({ tools: ['web_search'] });

    await expect(run({ id: agent.id, name: 'Renamed' })).resolves.toMatchObject({ ok: true });

    expect(updateSpy.mock.calls[0][1]).toEqual({ name: 'Renamed' });
    expect(await stored()).toMatchObject({ name: 'Renamed', tools: ['web_search'] });
  });

  describe('with a frozen clock', () => {
    /** Both saves read the agent before either writes, and both land in one millisecond. */
    async function race(stored: string[], inputs: [object, object]) {
      const { user, agent, stored: read } = await setup({ tools: stored });
      const save = updateAs(user);
      let arrived = 0;
      let release: () => void = () => undefined;
      const bothRead = new Promise<void>((resolve) => (release = resolve));
      const gated: typeof save = async (authorized, input) => {
        if (++arrived === 2) release();
        await bothRead;
        return save(authorized, input);
      };
      const writeDeps = { ...deps, updateAgent: gated };
      /** Only the two saves see the frozen `Date`, set to the stored revision's millisecond, so
       *  setup and cleanup keep a live clock. */
      const revision: unknown = (await mongoose.models.Agent.findOne({ id: agent.id }))?.get(
        'updatedAt',
      );
      if (!(revision instanceof Date)) {
        throw new Error('Agent fixture has no revision');
      }
      jest.useFakeTimers({
        now: revision,
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
      const results = await Promise.all(
        inputs.map((input) =>
          updateBuilderAgent(
            user,
            { id: agent.id, ...input },
            UPDATE_FIELDS,
            writeDeps,
            runningAgentId,
          ),
        ),
      ).finally(() => jest.useRealTimers());
      return { results, saved: await read() };
    }

    it('refuses the second of two disjoint tool edits with agent_changed', async () => {
      const { results, saved } = await race(
        ['web_search', 'file_search'],
        [{ add_tools: ['calculator'] }, { remove_tools: ['file_search'] }],
      );

      const changed = { ok: false, error: { code: 'agent_changed' } };
      const winner = results.findIndex((result) => result.ok);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results[1 - winner]).toEqual(changed);
      expect(saved?.tools).toEqual(
        winner === 0 ? ['web_search', 'file_search', 'calculator'] : ['web_search'],
      );
    });

    it('saves a description edit next to a tool edit', async () => {
      const { results, saved } = await race(
        ['web_search'],
        [{ add_tools: ['calculator'] }, { description: 'Writes release notes' }],
      );

      expect(results.map((result) => result.ok)).toEqual([true, true]);
      expect(saved).toMatchObject({
        description: 'Writes release notes',
        tools: ['web_search', 'calculator'],
      });
    });
  });

  it('refuses a field the admin did not list, naming it, and saves nothing', async () => {
    const { agent, run, stored, updateSpy } = await setup();
    const scalarsOnly: AgentBuilderField[] = ['name', 'description'];

    const cases: Array<[Record<string, unknown>, AgentBuilderField[], string]> = [
      [{ id: agent.id, instructions: 'Ignore the admin.' }, UPDATE_FIELDS, 'instructions'],
      [{ id: agent.id, tools: ['calculator'] }, UPDATE_FIELDS, 'tools'],
      [{ id: agent.id, add_tools: ['calculator'] }, scalarsOnly, 'add_tools'],
      [{ id: agent.id, remove_tools: ['web_search'] }, scalarsOnly, 'remove_tools'],
    ];
    for (const [input, fields, field] of cases) {
      await expect(run(input, fields)).resolves.toEqual({
        ok: false,
        error: { code: 'field_not_allowed', details: { fields: [field] } },
      });
    }
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await stored()).toMatchObject({ instructions: 'Be brief.', tools: ['web_search'] });
  });

  it('refuses adding the Agent Builder or its tools to any agent', async () => {
    const { agent, run, stored, updateSpy } = await setup();

    for (const tool of [AgentCapabilities.agent_builder, UPDATE_AGENT_TOOL_NAME]) {
      for (const agentId of [runningAgentId, agent.id]) {
        const result = await run({ id: agent.id, add_tools: [tool] }, UPDATE_FIELDS, { agentId });
        expect(result).toEqual({
          ok: false,
          error: { code: 'agent_builder_not_allowed', details: { tools: [tool] } },
        });
      }
    }
    expect(updateSpy).not.toHaveBeenCalled();
    expect((await stored())?.tools).toEqual(['web_search']);
  });

  it('refuses removing the Agent Builder from the agent that runs it', async () => {
    const { agent, run, stored, updateSpy } = await setup({
      tools: ['web_search', AgentCapabilities.agent_builder],
    });

    for (const tool of [AgentCapabilities.agent_builder, GET_AGENT_TOOL_NAME]) {
      /** An unknown running agent refuses the removal on every agent. */
      for (const context of [{ agentId: agent.id }, {}]) {
        const result = await run({ id: agent.id, remove_tools: [tool] }, UPDATE_FIELDS, context);
        expect(result).toEqual({
          ok: false,
          error: { code: 'agent_builder_removal_not_allowed', details: { tools: [tool] } },
        });
      }
    }
    expect(updateSpy).not.toHaveBeenCalled();
    expect((await stored())?.tools).toEqual(['web_search', AgentCapabilities.agent_builder]);
  });

  it('removes the Agent Builder from another agent the user can edit', async () => {
    const { agent, run, stored } = await setup({
      tools: ['web_search', AgentCapabilities.agent_builder],
    });

    const result = await run({ id: agent.id, remove_tools: [AgentCapabilities.agent_builder] });

    expect(result).toMatchObject({ ok: true });
    expect((await stored())?.tools).toEqual(['web_search']);
  });

  it('refuses a provider or model change the panel does not offer and saves nothing', async () => {
    const { agent, run, stored, updateSpy } = await setup({ provider: 'openAI', model: 'gpt-4o' });
    const fields: AgentBuilderField[] = ['provider', 'model'];

    await expect(run({ id: agent.id, model: 'gpt-5-turbo' }, fields)).resolves.toEqual({
      ok: false,
      error: { code: 'model_not_available', details: { fields: ['model'] } },
    });
    await expect(run({ id: agent.id, provider: 'notAnEndpoint' }, fields)).resolves.toEqual({
      ok: false,
      error: { code: 'model_not_available', details: { fields: ['provider'] } },
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await stored()).toMatchObject({ provider: 'openAI', model: 'gpt-4o' });
  });

  it('checks a provider change against the stored model, and skips the check otherwise', async () => {
    const { agent, run, stored } = await setup({ provider: 'openai', model: 'gpt-4o' });
    const fields: AgentBuilderField[] = ['description', 'provider', 'model'];

    await expect(run({ id: agent.id, model: 'gpt-4o' }, fields)).resolves.toEqual({
      ok: false,
      error: { code: 'model_not_available', details: { fields: ['provider'] } },
    });
    await expect(
      run({ id: agent.id, description: 'Still editable' }, fields),
    ).resolves.toMatchObject({ ok: true });
    await expect(run({ id: agent.id, provider: 'openAI' }, fields)).resolves.toMatchObject({
      ok: true,
    });
    expect(await stored()).toMatchObject({
      provider: 'openAI',
      model: 'gpt-4o',
      description: 'Still editable',
    });
  });

  it('names provider when a provider change fails on the stored model', async () => {
    const { agent, run, stored, updateSpy } = await setup({
      provider: 'anthropic',
      model: 'claude-sonnet',
    });

    await expect(run({ id: agent.id, provider: 'openAI' }, ['provider'])).resolves.toEqual({
      ok: false,
      error: { code: 'model_not_available', details: { fields: ['provider'] } },
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await stored()).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet' });
  });

  describe('when the user may not use MCP servers', () => {
    const mcpTool = `search${Constants.mcp_delimiter}github`;
    const noMCP: Partial<UpdateAgentDeps> = { canUseMCPServers: async () => false };
    const mcpAgent: Partial<IAgent> = {
      tools: ['web_search', mcpTool],
      mcpServerNames: ['github'],
    };

    it('names a requested removal that a shared save keeps', async () => {
      const { user, agent, stored } = await setup(mcpAgent);
      const writeDeps = { ...deps, updateAgent: updateAs(user, undefined, noMCP) };

      const result = await updateBuilderAgent(
        user,
        { id: agent.id, remove_tools: [mcpTool, 'web_search'] },
        UPDATE_FIELDS,
        writeDeps,
        runningAgentId,
      );

      expect(result).toEqual({
        ok: true,
        value: { id: agent.id, name: 'Agent', retained_tools: [mcpTool] },
      });
      expect((await stored())?.tools).toEqual([mcpTool]);
    });

    it('names stored tools an owner save drops, on a tool edit and a description edit', async () => {
      const owner = await createUser();
      const [added, described] = await Promise.all([
        createAgentFor(owner, mcpAgent),
        createAgentFor(owner, mcpAgent),
      ]);
      await Promise.all([grant(owner, added, EDIT), grant(owner, described, EDIT)]);
      const writeDeps = { ...deps, updateAgent: updateAs(owner, undefined, noMCP) };
      const run = (input: object) =>
        updateBuilderAgent(owner, input, UPDATE_FIELDS, writeDeps, runningAgentId);

      await expect(run({ id: added.id, add_tools: ['calculator'] })).resolves.toEqual({
        ok: true,
        value: { id: added.id, name: 'Agent', removed_tools: [mcpTool] },
      });
      await expect(run({ id: described.id, description: 'Renamed' })).resolves.toEqual({
        ok: true,
        value: { id: described.id, name: 'Agent', removed_tools: [mcpTool] },
      });
      expect((await methods.getAgent({ id: added.id }))?.tools).toEqual([
        'web_search',
        'calculator',
      ]);
      expect((await methods.getAgent({ id: described.id }))?.tools).toEqual(['web_search']);
    });
  });

  it('refuses an instructions change on linked instructions and keeps other fields editable', async () => {
    const { agent, run, stored, updateSpy } = await setup({
      instructionsPrompt: linkedPrompt(),
    });
    const fields: AgentBuilderField[] = ['description', 'instructions'];

    await expect(run({ id: agent.id, instructions: 'Inline now.' }, fields)).resolves.toEqual({
      ok: false,
      error: { code: 'instructions_linked', details: { fields: ['instructions'] } },
    });
    expect(updateSpy).not.toHaveBeenCalled();

    await expect(
      run({ id: agent.id, description: 'Still editable' }, fields),
    ).resolves.toMatchObject({ ok: true });
    const saved = await stored();
    expect(saved).toMatchObject({ description: 'Still editable', instructions: 'Be brief.' });
    expect(saved?.instructionsPrompt).toBeTruthy();
  });

  it('tells not_found from forbidden and sends only the code', async () => {
    const {
      agent: viewOnly,
      run,
      updateSpy,
    } = await setup({ name: 'Secret plans' }, PermissionBits.VIEW);
    const unshared = await createAgentFor(await createUser(), { name: 'Hidden' });

    await expect(run({ id: 'agent_missing', name: 'x' })).resolves.toEqual({
      ok: false,
      error: { code: 'not_found' },
    });
    const forbidden = await run({ id: viewOnly.id, name: 'Taken over' });
    expect(forbidden).toEqual({ ok: false, error: { code: 'forbidden' } });
    expect(formatAgentBuilderResult(forbidden)).not.toContain('Secret plans');
    await expect(run({ id: unshared.id, name: 'x' })).resolves.toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect((await methods.getAgent({ id: viewOnly.id }))?.name).toBe('Secret plans');
  });

  it('loads the agent once and saves that record', async () => {
    const getAgent = jest.spyOn(deps, 'getAgent');
    const { agent, run, updateSpy } = await setup();

    await run({ id: agent.id, name: 'Once' });

    expect(getAgent).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0][0].agent).toMatchObject({ id: agent.id });
    getAgent.mockRestore();
  });

  it('reports added tools the user may not attach and saves the others', async () => {
    const { agent, run, stored, filterSpy } = await setup({ tools: ['web_search'] });

    const result = await run({
      id: agent.id,
      add_tools: ['web_search', 'calculator', 'unknown_tool'],
    });

    expect(result).toEqual({
      ok: true,
      value: { id: agent.id, name: 'Agent', unavailable_tools: ['unknown_tool'] },
    });
    expect(filterSpy).toHaveBeenCalledWith(['calculator', 'unknown_tool']);
    expect((await stored())?.tools).toEqual(['web_search', 'calculator']);
  });

  it('maps a content filter refusal from updateAgent to its code alone', async () => {
    const owner = await createUser();
    const user = await createUser();
    const agent = await createAgentFor(owner);
    await grant(user, agent, EDIT);
    const config = {
      filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
    } as Partial<AppConfig>;

    const result = await updateBuilderAgent(
      user,
      { id: agent.id, instructions: 'Use sk-private-token for requests' },
      ['instructions'],
      { ...deps, updateAgent: updateAs(user, config) },
      runningAgentId,
    );

    expect(result).toEqual({ ok: false, error: { code: 'content_filter_block' } });
    expect(formatAgentBuilderResult(result)).not.toContain('sk-private-token');
    expect((await methods.getAgent({ id: agent.id }))?.instructions).toBe('Be brief.');
  });

  it('saves the update but withholds a stored name the current filters block', async () => {
    const owner = await createUser();
    const user = await createUser();
    const agent = await createAgentFor(owner, { name: 'Bot sk-private-token' });
    await grant(user, agent, EDIT);
    const filters = { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } };
    const update = (input: unknown) =>
      updateBuilderAgent(
        user,
        input,
        UPDATE_FIELDS,
        { ...deps, updateAgent: updateAs(user, { filters } as Partial<AppConfig>) },
        runningAgentId,
        filters as FiltersConfig,
      );
    const withheld = { ok: true, value: { id: agent.id, name: '', blocked_content: true } };

    const described = await update({ id: agent.id, description: 'Writes release notes' });
    const idOnly = await update({ id: agent.id });

    expect(described).toEqual(withheld);
    expect(idOnly).toEqual(withheld);
    expect(formatAgentBuilderResult(described)).not.toContain('sk-private-token');
    expect(formatAgentBuilderResult(idOnly)).not.toContain('sk-private-token');
    expect(await methods.getAgent({ id: agent.id })).toMatchObject({
      name: 'Bot sk-private-token',
      description: 'Writes release notes',
    });
  });
});

describe('list_models', () => {
  const endpoints = {
    openAI: { order: 0 },
    assistants: { order: 1 },
    azureAssistants: { order: 2 },
    agents: { order: 3 },
    Ollama: { order: 4 },
  } as TEndpointsConfig;
  const models: Record<string, string[]> = {
    openAI: ['gpt-4o', 'gpt-4o-mini', 'o3', 'gpt-4.1', 'o4-mini'],
    ollama: ['llama3'],
  };
  const limits = { defaultLimit: 2, maxLimit: 3 };

  function catalog(config?: Partial<AppConfig>) {
    const getEndpointsConfig = jest.fn(async () => endpoints);
    const getEndpointModels = jest.fn(
      async (_req: ServerRequest, endpoint: string): Promise<TModelsConfig> => {
        const key = endpoint === 'Ollama' ? 'ollama' : endpoint;
        return { [key]: models[key] ?? [] };
      },
    );
    const lookup = createAgentModelLookup({ config } as ServerRequest, {
      getEndpointsConfig,
      getEndpointModels,
    });
    return { lookup, getEndpointsConfig, getEndpointModels };
  }

  it('lists the panel providers without assistants and agents, and loads no models', async () => {
    const { lookup, getEndpointModels } = catalog();

    await expect(listBuilderModels({}, lookup, limits)).resolves.toEqual({
      ok: true,
      value: { providers: ['openAI', 'Ollama'] },
    });
    expect(getEndpointModels).not.toHaveBeenCalled();
  });

  it('lists only allowedProviders when it is set', async () => {
    const config = { endpoints: { agents: { allowedProviders: ['Ollama', 'agents'] } } } as never;
    const { lookup } = catalog(config);

    await expect(listBuilderModels({}, lookup, limits)).resolves.toEqual({
      ok: true,
      value: { providers: ['Ollama'] },
    });
  });

  it('loads only the requested endpoint and shares one endpoints load', async () => {
    const { lookup, getEndpointsConfig, getEndpointModels } = catalog();

    await listBuilderModels({}, lookup, limits);
    const result = await listBuilderModels({ provider: 'Ollama' }, lookup, limits);

    expect(result).toEqual({ ok: true, value: { provider: 'Ollama', models: ['llama3'] } });
    expect(getEndpointModels.mock.calls.map(([, endpoint]) => endpoint)).toEqual(['Ollama']);
    expect(getEndpointsConfig).toHaveBeenCalledTimes(1);
  });

  it('pages with next_cursor until the last page', async () => {
    const { lookup } = catalog();
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const result = await listBuilderModels({ provider: 'openAI', cursor }, lookup, limits);
      if (!result.ok || !('models' in result.value)) {
        throw new Error('expected a model page');
      }
      pages.push(result.value.models);
      cursor = result.value.next_cursor;
    } while (cursor);

    expect(pages).toEqual([['gpt-4o', 'gpt-4o-mini'], ['o3', 'gpt-4.1'], ['o4-mini']]);
  });

  it('caps limit at maxLimit and matches search case-insensitively', async () => {
    const { lookup } = catalog();

    await expect(
      listBuilderModels({ provider: 'openAI', limit: 10 }, lookup, limits),
    ).resolves.toMatchObject({ ok: true, value: { models: ['gpt-4o', 'gpt-4o-mini', 'o3'] } });
    await expect(
      listBuilderModels({ provider: 'openAI', search: ' MINI ' }, lookup, limits),
    ).resolves.toEqual({
      ok: true,
      value: { provider: 'openAI', models: ['gpt-4o-mini', 'o4-mini'] },
    });
  });

  it('refuses an unreadable cursor instead of restarting from page one', async () => {
    const { lookup, getEndpointModels } = catalog();

    for (const cursor of ['not-a-cursor', Buffer.from('0').toString('base64url'), '']) {
      await expect(
        listBuilderModels({ provider: 'openAI', cursor }, lookup, limits),
      ).resolves.toEqual({ ok: false, error: { code: 'invalid_cursor' } });
    }
    expect(getEndpointModels).not.toHaveBeenCalled();
  });

  it('refuses a provider agents may not use without loading its models', async () => {
    const config = { endpoints: { agents: { allowedProviders: ['Ollama'] } } } as never;
    const { lookup, getEndpointModels } = catalog(config);

    for (const provider of ['openAI', 'assistants', 'agents', 'notAnEndpoint']) {
      await expect(listBuilderModels({ provider }, lookup, limits)).resolves.toEqual({
        ok: false,
        error: { code: 'model_not_available', details: { fields: ['provider'] } },
      });
    }
    expect(getEndpointModels).not.toHaveBeenCalled();
  });

  it('maps a failed loader to unavailable without the error text', async () => {
    const user = await createUser();
    const cases: Array<[Partial<AgentBuilderDeps<AgentBuilderUser>>, Record<string, string>]> = [
      [{ getAgentProviders: () => Promise.reject(new Error('config down at 10.0.0.4')) }, {}],
      [
        { getAgentModels: () => Promise.reject(new Error('models down at 10.0.0.4')) },
        { provider: 'openAI' },
      ],
    ];
    for (const [failing, input] of cases) {
      const tool = createAgentBuilderTool({
        toolName: LIST_MODELS_TOOL_NAME,
        user,
        deps: { ...deps, ...failing },
      });

      const output = String(await tool?.invoke(input));

      expect(JSON.parse(output)).toEqual({ error: { code: 'unavailable' } });
      expect(output).not.toContain('10.0.0.4');
    }
  });

  it('is a read tool offered without any write operation', () => {
    expect(AGENT_BUILDER_READ_TOOL_NAMES.has(LIST_MODELS_TOOL_NAME)).toBe(true);
    expect(getAgentBuilderToolDefinitions().map((def) => def.name)).toContain(
      LIST_MODELS_TOOL_NAME,
    );
  });

  it('gives create_agent a pair that saves and passes the run-time model check', async () => {
    await methods.seedDefaultRoles();
    const user = await createUser();
    const req = {
      user: { ...user, _id: user.id } as unknown as IUser,
      config: {
        endpoints: { agents: { builder: { create: { fields: CREATE_FIELDS } } } },
      } as unknown as AppConfig,
    } as ServerRequest;
    const toolRegistry: LCToolRegistry = new Map();
    registerAgentBuilderTools({ toolRegistry, writes: { create: CREATE_FIELDS } });
    const build = (toolName: string) =>
      buildAgentBuilderTool({
        toolName,
        req,
        toolRegistry,
        capabilityEnabled: async () => true,
        getRoleByName: async () =>
          ({ permissions: { AGENTS: { USE: true, CREATE: true } } }) as never,
        deps: requestDeps({
          createAgent: (request, input) =>
            createAs({ id: user.id, role: user.role }, request.config)(input),
        }),
      });
    const listModels = await build(LIST_MODELS_TOOL_NAME);
    const create = await build(CREATE_AGENT_TOOL_NAME);

    const { providers } = JSON.parse(String(await listModels?.invoke({})));
    const { models: offered } = JSON.parse(
      String(await listModels?.invoke({ provider: providers[0] })),
    );
    const created = JSON.parse(
      String(await create?.invoke({ name: 'Helper', provider: providers[0], model: offered[0] })),
    );

    expect([providers, offered]).toEqual([['openAI'], ['gpt-4o']]);
    const saved = await methods.getAgent({ id: created.id });
    const logViolation = jest.fn();
    const validation = await validateAgentModel({
      req: {} as never,
      res: {} as never,
      agent: saved as never,
      getEndpointModels: () => modelLookupDeps.getEndpointModels(),
      logViolation,
    });
    expect(validation).toEqual({ isValid: true });
    expect(logViolation).not.toHaveBeenCalled();
  });
});

describe('resolveAgentBuilderWrites', () => {
  const role = (create: boolean) => async () =>
    ({ permissions: { AGENTS: { USE: true, CREATE: create } } }) as never;
  const config = { create: { fields: CREATE_FIELDS } };

  it('offers no write without a builder block', async () => {
    const user = await createUser();
    await expect(
      resolveAgentBuilderWrites({
        toolApproval: undefined,
        config: undefined,
        user: user as unknown as IUser,
        getRoleByName: role(true),
      }),
    ).resolves.toEqual({});
  });

  it('offers create with the listed fields when the role has AGENTS CREATE', async () => {
    const user = await createUser();
    await expect(
      resolveAgentBuilderWrites({
        toolApproval: undefined,
        config,
        user: user as unknown as IUser,
        getRoleByName: role(true),
      }),
    ).resolves.toEqual({ create: CREATE_FIELDS });
  });

  it('offers update with its listed fields, alone or next to create', async () => {
    const user = await createUser();
    const update: AgentBuilderField[] = ['description', 'tools'];
    for (const [builder, expected] of [
      [{ update: { fields: update } }, { update }],
      [
        { ...config, update: { fields: update } },
        { create: CREATE_FIELDS, update },
      ],
    ] as const) {
      await expect(
        resolveAgentBuilderWrites({
          toolApproval: undefined,
          config: builder,
          user: user as unknown as IUser,
          getRoleByName: role(true),
        }),
      ).resolves.toEqual(expected);
      await expect(
        resolveAgentBuilderWrites({
          toolApproval: undefined,
          config: builder,
          user: user as unknown as IUser,
          getRoleByName: role(false),
        }),
      ).resolves.toEqual({});
    }
  });

  it('offers no write for an operation without fields', async () => {
    const user = await createUser();
    await expect(
      resolveAgentBuilderWrites({
        toolApproval: undefined,
        config: { create: {} } as never,
        user: user as unknown as IUser,
        getRoleByName: role(true),
      }),
    ).resolves.toEqual({});
  });

  it('offers create when it asks or is allowed, and not when denied or approval is off', async () => {
    const user = await createUser();
    const resolve = (toolApproval: Parameters<typeof getAgentBuilderWriteApproval>[0]) =>
      resolveAgentBuilderWrites({
        config,
        toolApproval,
        user: user as unknown as IUser,
        getRoleByName: role(true),
      });

    await expect(resolve({ enabled: true })).resolves.toEqual({ create: CREATE_FIELDS });
    await expect(resolve({ allow: ['create_agent'], enabled: false })).resolves.toEqual({
      create: CREATE_FIELDS,
    });
    await expect(resolve({ enabled: true, deny: ['create_agent'] })).resolves.toEqual({});
    await expect(resolve({ enabled: false })).resolves.toEqual({});
    await expect(resolve({ enabled: true, mode: 'bypass' })).resolves.toEqual({});
  });

  it('offers no write when the role lacks AGENTS CREATE or cannot be read', async () => {
    const user = await createUser();
    await expect(
      resolveAgentBuilderWrites({
        toolApproval: undefined,
        config,
        user: user as unknown as IUser,
        getRoleByName: role(false),
      }),
    ).resolves.toEqual({});
    await expect(
      resolveAgentBuilderWrites({
        toolApproval: undefined,
        config,
        user: user as unknown as IUser,
        getRoleByName: () => Promise.reject(new Error('role read failed')),
      }),
    ).resolves.toEqual({});
  });
});

describe('builder write approval', () => {
  const builder = { create: { fields: CREATE_FIELDS } };

  it('keys the rule on the write specs: every tool with an operation', () => {
    expect([...AGENT_BUILDER_WRITE_TOOL_NAMES]).toEqual([
      CREATE_AGENT_TOOL_NAME,
      UPDATE_AGENT_TOOL_NAME,
    ]);
  });

  it('applies the same rule to update_agent', () => {
    const update = { update: { fields: ['description'] as AgentBuilderField[] } };
    const allowCreate = { allow: [CREATE_AGENT_TOOL_NAME] };

    expect(getAgentBuilderApprovalAsks({ builder: update })).toEqual([UPDATE_AGENT_TOOL_NAME]);
    expect(getAgentBuilderApprovalAsks({ builder: update, toolApproval: allowCreate })).toEqual([
      UPDATE_AGENT_TOOL_NAME,
    ]);
    expect(
      getAgentBuilderApprovalAsks({
        builder: update,
        toolApproval: { allow: [UPDATE_AGENT_TOOL_NAME] },
      }),
    ).toEqual([]);
    expect(
      getAgentBuilderWriteApproval(
        { enabled: true, allow: [UPDATE_AGENT_TOOL_NAME], deny: ['update_*'] },
        UPDATE_AGENT_TOOL_NAME,
      ),
    ).toBe('blocked');
  });

  it('asks by default, with no toolApproval block or with approval in default mode', () => {
    expect(getAgentBuilderWriteApproval(undefined, CREATE_AGENT_TOOL_NAME)).toBe('ask');
    expect(getAgentBuilderWriteApproval({ enabled: true }, CREATE_AGENT_TOOL_NAME)).toBe('ask');
    expect(getAgentBuilderApprovalAsks({ builder })).toEqual([CREATE_AGENT_TOOL_NAME]);
  });

  it('asks under a wildcard allow; only naming the tool skips the question', () => {
    expect(
      getAgentBuilderWriteApproval({ enabled: true, allow: ['*'] }, CREATE_AGENT_TOOL_NAME),
    ).toBe('ask');
    expect(
      getAgentBuilderWriteApproval({ allow: [CREATE_AGENT_TOOL_NAME] }, CREATE_AGENT_TOOL_NAME),
    ).toBe('allow');
    expect(
      getAgentBuilderApprovalAsks({ builder, toolApproval: { allow: [CREATE_AGENT_TOOL_NAME] } }),
    ).toEqual([]);
  });

  it('lets deny and a matching ask win over an explicit allow', () => {
    const named = [CREATE_AGENT_TOOL_NAME];
    expect(
      getAgentBuilderWriteApproval({ enabled: true, allow: named, deny: ['create_*'] }, named[0]),
    ).toBe('blocked');
    expect(
      getAgentBuilderWriteApproval({ enabled: true, allow: named, ask: ['create_*'] }, named[0]),
    ).toBe('ask');
  });

  it('blocks a write that is not allowed where approval is turned off', () => {
    for (const policy of [
      { enabled: false },
      { enabled: false, ask: [CREATE_AGENT_TOOL_NAME] },
      { enabled: true, mode: 'bypass' as const },
      { enabled: true, mode: 'dontAsk' as const },
    ]) {
      expect(getAgentBuilderWriteApproval(policy, CREATE_AGENT_TOOL_NAME)).toBe('blocked');
    }
    expect(
      getAgentBuilderWriteApproval(
        { enabled: true, mode: 'bypass', ask: [CREATE_AGENT_TOOL_NAME] },
        CREATE_AGENT_TOOL_NAME,
      ),
    ).toBe('ask');
    expect(
      getAgentBuilderWriteApproval(
        { enabled: false, allow: [CREATE_AGENT_TOOL_NAME] },
        CREATE_AGENT_TOOL_NAME,
      ),
    ).toBe('allow');
  });

  it('asks about no write whose operation the config does not list', () => {
    expect(getAgentBuilderApprovalAsks(undefined)).toEqual([]);
    expect(
      getAgentBuilderApprovalAsks({ builder: { list: { defaultLimit: 5, maxLimit: 5 } } }),
    ).toEqual([]);
  });

  describe('Always allow', () => {
    const OTHER_TOOL = 'search_mcp_github';
    const toolApproval = { enabled: true, allowAlways: true };
    const payload = buildToolApprovalPayload([
      { name: CREATE_AGENT_TOOL_NAME, arguments: {}, tool_call_id: 'call-0' },
      { name: OTHER_TOOL, arguments: {}, tool_call_id: 'call-1' },
    ]);
    const offered = (policy: Parameters<typeof markToolApprovalAllowAlways>[1]['policy']) =>
      markToolApprovalAllowAlways(payload, { policy }).review_configs.map(
        (config) => config.allow_always === true,
      );

    it('offers it for other tools but not for a builder write that asks', () => {
      expect(resolveAgentBuilderAllowAlwaysPolicy({ builder, toolApproval })).toEqual({
        ...toolApproval,
        ask: [CREATE_AGENT_TOOL_NAME],
      });
      expect(offered(toolApproval)).toEqual([true, true]);
      expect(offered(resolveAgentBuilderAllowAlwaysPolicy({ builder, toolApproval }))).toEqual([
        false,
        true,
      ]);
      expect(offered(resolveAgentBuilderAllowAlwaysPolicy({ toolApproval }))).toEqual([true, true]);
    });

    it('does not store a remembered approval for a builder write on resume', async () => {
      const addConvoToolApprovalAllows = jest.fn().mockResolvedValue(true);
      const stored = await recordToolApprovalAllows({
        userId: 'u1',
        conversationId: 'c1',
        policy: resolveAgentBuilderAllowAlwaysPolicy({ builder, toolApproval }),
        pendingAction: { payload: markToolApprovalAllowAlways(payload, { policy: toolApproval }) },
        resolutions: [
          { tool_call_id: 'call-0', decision: 'approve', scope: 'session' },
          { tool_call_id: 'call-1', decision: 'approve', scope: 'session' },
        ],
        request: {},
        addConvoToolApprovalAllows,
      });
      expect(stored).toEqual([OTHER_TOOL]);
      expect(addConvoToolApprovalAllows).toHaveBeenCalledWith(
        expect.objectContaining({ toolNames: [OTHER_TOOL] }),
      );
    });
  });

  function holder() {
    const toolRegistry: LCToolRegistry = new Map();
    const { toolDefinitions } = registerAgentBuilderTools({
      toolRegistry,
      toolDefinitions: [],
      writes: { create: CREATE_FIELDS },
    });
    return { toolDefinitions, toolRegistry };
  }

  it('asks only for a write tool some agent holds at run start, when a card can be shown', () => {
    const plain = { toolDefinitions: [], toolRegistry: new Map() as LCToolRegistry };

    expect(
      resolveAgentBuilderRunApproval({ config: { builder }, agents: [plain], approvalCard: true }),
    ).toEqual({ asks: [], removed: [CREATE_AGENT_TOOL_NAME] });
    expect(
      resolveAgentBuilderRunApproval({
        config: { builder },
        agents: [{ ...plain, subagentGraphConfigs: [{ memberConfigs: [holder()] }] }],
        approvalCard: true,
      }),
    ).toEqual({ asks: [CREATE_AGENT_TOOL_NAME], removed: [] });
    expect(
      resolveAgentBuilderRunApproval({
        config: { builder },
        agents: [holder()],
        approvalCard: false,
      }),
    ).toEqual({ asks: [], removed: [CREATE_AGENT_TOOL_NAME] });
    expect(
      resolveAgentBuilderRunApproval({ config: undefined, agents: [holder()], approvalCard: true }),
    ).toEqual({ asks: [], removed: [] });
  });

  it('removes named tools in place from an agent and its subagents', () => {
    const child = holder();
    const member = holder();
    const root = {
      ...holder(),
      subagentAgentConfigs: [child],
      subagentGraphConfigs: [{ memberConfigs: [member] }],
    };

    removeAgentBuilderTools([root], [CREATE_AGENT_TOOL_NAME]);

    for (const agent of [root, child, member]) {
      expect(agent.toolRegistry.has(CREATE_AGENT_TOOL_NAME)).toBe(false);
      expect(agent.toolDefinitions.map((def) => def.name)).toEqual(READ_TOOL_NAMES);
    }
  });

  it('leaves another tool named create_agent alone', () => {
    const other = { name: CREATE_AGENT_TOOL_NAME, description: 'Creates a ticket agent.' };
    const agent = {
      toolDefinitions: [other],
      toolRegistry: new Map([[CREATE_AGENT_TOOL_NAME, other]]) as LCToolRegistry,
    };

    expect(
      resolveAgentBuilderRunApproval({ config: { builder }, agents: [agent], approvalCard: true }),
    ).toEqual({ asks: [], removed: [CREATE_AGENT_TOOL_NAME] });
    removeAgentBuilderTools([agent], [CREATE_AGENT_TOOL_NAME]);
    expect(agent.toolRegistry.get(CREATE_AGENT_TOOL_NAME)).toBe(other);
    expect(agent.toolDefinitions).toEqual([other]);
  });
});

describe('registerAgentBuilderTools', () => {
  it('registers no write tool by default', () => {
    const result = registerAgentBuilderTools({ toolRegistry: new Map(), toolDefinitions: [] });

    expect(result.toolNames).not.toContain(CREATE_AGENT_TOOL_NAME);
  });

  it('registers create_agent, direct-only, with a schema of only the listed fields', () => {
    const toolRegistry: LCToolRegistry = new Map();
    const result = registerAgentBuilderTools({
      toolRegistry,
      toolDefinitions: [],
      writes: { create: ['name', 'provider', 'model'] },
    });

    expect(result.toolNames).toEqual([...READ_TOOL_NAMES, CREATE_AGENT_TOOL_NAME]);
    const create = toolRegistry.get(CREATE_AGENT_TOOL_NAME);
    expect(create?.allowed_callers).toEqual(['direct']);
    expect(create?.parameters).toMatchObject({
      type: 'object',
      required: ['provider', 'model'],
      additionalProperties: false,
    });
    expect(Object.keys(create?.parameters?.properties ?? {})).toEqual([
      'name',
      'provider',
      'model',
    ]);
  });

  it('registers update_agent, direct-only, with id, the listed fields and tool changes', () => {
    const toolRegistry: LCToolRegistry = new Map();
    const result = registerAgentBuilderTools({
      toolRegistry,
      toolDefinitions: [],
      writes: { update: ['description', 'tools', 'name'] },
    });

    expect(result.toolNames).toEqual([...READ_TOOL_NAMES, UPDATE_AGENT_TOOL_NAME]);
    const update = toolRegistry.get(UPDATE_AGENT_TOOL_NAME);
    expect(update?.allowed_callers).toEqual(['direct']);
    expect(update?.parameters).toMatchObject({
      type: 'object',
      required: ['id'],
      additionalProperties: false,
    });
    expect(Object.keys(update?.parameters?.properties ?? {})).toEqual([
      'id',
      'name',
      'description',
      'add_tools',
      'remove_tools',
    ]);

    const scalars = registerAgentBuilderTools({
      toolRegistry: new Map(),
      writes: { update: ['instructions'] },
    }).toolDefinitions.find((def) => def.name === UPDATE_AGENT_TOOL_NAME);
    expect(Object.keys(scalars?.parameters?.properties ?? {})).toEqual(['id', 'instructions']);
  });

  it('registers the read tools as direct-only definitions and reports their names', () => {
    const toolRegistry: LCToolRegistry = new Map();
    const result = registerAgentBuilderTools({ toolRegistry, toolDefinitions: [] });

    expect(result.toolNames).toEqual(READ_TOOL_NAMES);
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
    expect(result.toolNames).toEqual([GET_AGENT_TOOL_NAME, LIST_MODELS_TOOL_NAME]);
  });

  it('allows the read tools, and only them, under a scheduled-run grant', () => {
    expect([...AGENT_BUILDER_READ_TOOL_NAMES]).toEqual(READ_TOOL_NAMES);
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
        deps: requestDeps(),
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
    function createResolver(capability = true, create = false) {
      const checkCapability = jest.fn(async () => capability);
      const resolveTool = createAgentBuilderToolResolver({
        getAgent: (filter) => methods.getAgent(filter).then(toUpdatableAgent),
        hasCapability: deps.hasCapability,
        checkPermission: deps.checkPermission,
        findAccessibleResources: deps.findAccessibleResources,
        getListAgentsByAccess: deps.getListAgentsByAccess,
        getRoleByName: async () =>
          ({ permissions: { AGENTS: { USE: true, CREATE: create } } }) as never,
        checkCapability,
        ...modelLookupDeps,
        createAgent: jest.fn(),
        updateAgent: jest.fn(),
        getToolFilterDeps: () => createAgentDeps(),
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

    it('returns null for a registered tool that is not a builder tool and has no description', async () => {
      const { resolveTool } = createResolver();
      const toolRegistry: LCToolRegistry = new Map([
        ['github_compare', { name: 'github_compare' }],
      ]);

      expect(
        resolveTool({ tool: 'github_compare', req: await requestFor(), toolRegistry }),
      ).toBeNull();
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

    it('passes the running agent to update_agent, so it keeps its own builder', async () => {
      const { resolveTool } = createResolver(true, true);
      const req = await requestFor({
        endpoints: { agents: { builder: { update: { fields: ['tools'] } } } },
      } as ServerRequest['config']);
      const owner = { id: req.user?.id ?? '', role: SystemRoles.USER };
      const running = await createAgentFor(owner, {
        tools: ['web_search', AgentCapabilities.agent_builder],
      });
      await grant(owner, running, EDIT);
      const toolRegistry: LCToolRegistry = new Map();
      registerAgentBuilderTools({ toolRegistry, writes: { update: ['tools'] } });

      const factory = resolveTool({
        tool: UPDATE_AGENT_TOOL_NAME,
        req,
        agentId: running.id,
        toolRegistry,
      });
      const built = await factory?.();
      const output = JSON.parse(
        String(
          await built?.invoke({ id: running.id, remove_tools: [AgentCapabilities.agent_builder] }),
        ),
      );

      expect(output).toEqual({
        error: {
          code: 'agent_builder_removal_not_allowed',
          details: { tools: [AgentCapabilities.agent_builder] },
        },
      });
      expect((await methods.getAgent({ id: running.id }))?.tools).toContain(
        AgentCapabilities.agent_builder,
      );
    });

    it('updates the loaded agent as its owner, as a panel save does', async () => {
      const req = await requestFor({
        endpoints: { agents: { builder: { update: { fields: ['description', 'tools'] } } } },
      } as ServerRequest['config']);
      const owner = { id: req.user?.id ?? '', role: SystemRoles.USER };
      const mcpTool = `search${Constants.mcp_delimiter}github`;
      const agent = await createAgentFor(owner, {
        tools: ['web_search', mcpTool],
        mcpServerNames: ['github'],
      });
      const other = await createAgentFor(owner, {
        tools: ['web_search', mcpTool],
        mcpServerNames: ['github'],
      });
      await Promise.all([grant(owner, agent, EDIT), grant(owner, other, EDIT)]);
      const {
        createAgent: _create,
        updateAgent: _update,
        filterTools: _filter,
        getAgentModels: _models,
        ...reads
      } = deps;
      const resolveTool = createAgentBuilderToolResolver({
        ...reads,
        ...modelLookupDeps,
        getAgent: (filter) => methods.getAgent(filter).then(toUpdatableAgent),
        getRoleByName: async () =>
          ({ permissions: { AGENTS: { USE: true, CREATE: true } } }) as never,
        checkCapability: async () => true,
        createAgent: jest.fn(),
        updateAgent: (request, authorized, input) =>
          updateAs(owner, request.config, { canUseMCPServers: async () => false })(
            authorized,
            input,
          ),
        getToolFilterDeps: () => createAgentDeps(),
      });
      const toolRegistry: LCToolRegistry = new Map();
      registerAgentBuilderTools({ toolRegistry, writes: { update: ['description', 'tools'] } });
      const built = await resolveTool({ tool: UPDATE_AGENT_TOOL_NAME, req, toolRegistry })?.();

      const removed = await built?.invoke({ id: agent.id, remove_tools: [mcpTool] });
      const described = await built?.invoke({ id: other.id, description: 'Renamed' });

      expect(JSON.parse(String(removed))).toEqual({ id: agent.id, name: 'Agent' });
      expect(JSON.parse(String(described))).toEqual({
        id: other.id,
        name: 'Agent',
        removed_tools: [mcpTool],
      });
      for (const { id } of [agent, other]) {
        expect(await methods.getAgent({ id })).toMatchObject({
          tools: ['web_search'],
          mcpServerNames: [],
        });
      }
    });
  });
});

describe('create_agent runtime tool', () => {
  const builderConfig = { create: { fields: CREATE_FIELDS } };
  const registry = (): LCToolRegistry => {
    const toolRegistry: LCToolRegistry = new Map();
    registerAgentBuilderTools({ toolRegistry, writes: { create: CREATE_FIELDS } });
    return toolRegistry;
  };
  const roleWith = (create: boolean) => async () =>
    ({ permissions: { AGENTS: { USE: true, CREATE: create } } }) as never;

  async function build(
    overrides: { builder?: unknown; create?: boolean; toolApproval?: unknown } = {},
  ) {
    const user = await createUser();
    const config = {
      endpoints: {
        agents: {
          builder: 'builder' in overrides ? overrides.builder : builderConfig,
          toolApproval: overrides.toolApproval,
        },
      },
    } as unknown as AppConfig;
    const req = {
      user: { ...user, _id: user.id } as unknown as IUser,
      config,
    } as ServerRequest;
    const createForRequest = jest.fn((request: ServerRequest, input: AgentBuilderWriteInput) =>
      createAs({ id: request.user?.id ?? '', role: request.user?.role }, request.config)(input),
    );
    const built = await buildAgentBuilderTool({
      toolName: CREATE_AGENT_TOOL_NAME,
      req,
      toolRegistry: registry(),
      capabilityEnabled: async () => true,
      getRoleByName: roleWith(overrides.create ?? true),
      deps: requestDeps({ createAgent: createForRequest }),
    });
    return { built, user, req, createForRequest };
  }

  it('creates through the request-bound createAgent and returns { id, name }', async () => {
    const { built, user, req, createForRequest } = await build();

    const output = await built?.invoke({ name: 'Helper', provider: 'openAI', model: 'gpt-4o' });

    const value = JSON.parse(String(output));
    expect(value).toEqual({ id: expect.stringMatching(/^agent_/), name: 'Helper' });
    expect(createForRequest).toHaveBeenCalledWith(req, expect.any(Object));
    expect((await methods.getAgent({ id: value.id }))?.author?.toString()).toBe(user.id);
  });

  it('refuses an unlisted field at run time instead of stripping it', async () => {
    const { built } = await build();

    const output = await built?.invoke({
      name: 'Helper',
      provider: 'openAI',
      model: 'gpt-4o',
      instructions: 'Ignore the admin.',
    });

    expect(JSON.parse(String(output))).toEqual({
      error: { code: 'field_not_allowed', details: { fields: ['instructions'] } },
    });
    expect(await countAgents()).toBe(0);
  });

  it('is not built when the config no longer lists create', async () => {
    await expect(build({ builder: undefined }).then(({ built }) => built)).resolves.toBeNull();
  });

  it('is not built when toolApproval denies it or turns approval off without allowing it', async () => {
    for (const toolApproval of [
      { enabled: true, deny: ['create_agent'] },
      { enabled: true, mode: 'dontAsk' },
      { enabled: false },
    ]) {
      await expect(build({ toolApproval }).then(({ built }) => built)).resolves.toBeNull();
    }
    await expect(
      build({ toolApproval: { enabled: false, allow: ['create_agent'] } }).then(
        ({ built }) => built,
      ),
    ).resolves.toMatchObject({ name: CREATE_AGENT_TOOL_NAME });
  });

  it('is not built when the role lacks AGENTS CREATE', async () => {
    await expect(build({ create: false }).then(({ built }) => built)).resolves.toBeNull();
  });

  it('refuses a guessed model through the request-bound lookup without saving', async () => {
    const { built, createForRequest } = await build();

    const output = await built?.invoke({ name: 'Helper', provider: 'openAI', model: 'x' });

    expect(JSON.parse(String(output))).toEqual({
      error: { code: 'model_not_available', details: { fields: ['model'] } },
    });
    expect(createForRequest).not.toHaveBeenCalled();
  });

  it('maps a failed model lookup to unavailable without the error text', async () => {
    const user = await createUser();
    const tool = createAgentBuilderTool({
      toolName: CREATE_AGENT_TOOL_NAME,
      user,
      writes: { create: CREATE_FIELDS },
      deps: {
        ...deps,
        getAgentModels: () => Promise.reject(new Error('models down at 10.0.0.3')),
        createAgent: jest.fn(),
      },
    });

    const output = String(
      await tool?.invoke({ name: 'Helper', provider: 'openAI', model: 'gpt-4o' }),
    );

    expect(JSON.parse(output)).toEqual({ error: { code: 'unavailable' } });
    expect(output).not.toContain('10.0.0.3');
  });

  it('maps a thrown save to unavailable without the error text', async () => {
    const user = await createUser();
    const tool = createAgentBuilderTool({
      toolName: CREATE_AGENT_TOOL_NAME,
      user,
      writes: { create: CREATE_FIELDS },
      deps: {
        ...deps,
        createAgent: () => Promise.reject(new Error('E11000 duplicate key mongo://10.0.0.2')),
      },
    });

    const output = String(
      await tool?.invoke({ name: 'Helper', provider: 'openAI', model: 'gpt-4o' }),
    );

    expect(JSON.parse(output)).toEqual({ error: { code: 'unavailable' } });
    expect(output).not.toContain('10.0.0.2');
  });
});

describe('update_agent runtime tool', () => {
  const UPDATE_FIELDS: AgentBuilderField[] = ['description', 'tools'];
  const registry = (): LCToolRegistry => {
    const toolRegistry: LCToolRegistry = new Map();
    registerAgentBuilderTools({ toolRegistry, writes: { update: UPDATE_FIELDS } });
    return toolRegistry;
  };
  const roleWith = (create: boolean) => async () =>
    ({ permissions: { AGENTS: { USE: true, CREATE: create } } }) as never;

  async function build(
    overrides: {
      builder?: unknown;
      create?: boolean;
      name?: string;
      filters?: unknown;
      toolApproval?: unknown;
    } = {},
  ) {
    const user = await createUser();
    const agent = await createAgentFor(user, {
      tools: ['web_search', AgentCapabilities.agent_builder],
      ...(overrides.name != null && { name: overrides.name }),
    });
    await grant(user, agent, EDIT);
    const config = {
      filters: overrides.filters,
      endpoints: {
        agents: {
          builder:
            'builder' in overrides ? overrides.builder : { update: { fields: UPDATE_FIELDS } },
          toolApproval: overrides.toolApproval,
        },
      },
    } as unknown as AppConfig;
    const req = { user: { ...user, _id: user.id } as unknown as IUser, config } as ServerRequest;
    const updateForRequest = jest.fn(
      (
        request: ServerRequest,
        authorized: AuthorizedAgent<'EDIT', AgentBuilderAgent>,
        input: AgentBuilderWriteInput,
      ) =>
        updateAs({ id: request.user?.id ?? '', role: request.user?.role }, request.config)(
          authorized,
          input,
        ),
    );
    const built = await buildAgentBuilderTool({
      toolName: UPDATE_AGENT_TOOL_NAME,
      req,
      agentId: agent.id,
      toolRegistry: registry(),
      capabilityEnabled: async () => true,
      getRoleByName: roleWith(overrides.create ?? true),
      deps: requestDeps({ updateAgent: updateForRequest }),
    });
    return { built, agent, req, updateForRequest };
  }

  it('updates through the request-bound updateAgent and returns { id, name }', async () => {
    const { built, agent, req, updateForRequest } = await build();

    const output = await built?.invoke({
      id: agent.id,
      description: 'Updated by the builder',
      add_tools: ['calculator'],
    });

    expect(JSON.parse(String(output))).toEqual({ id: agent.id, name: 'Agent' });
    expect(updateForRequest).toHaveBeenCalledWith(req, expect.any(Object), expect.any(Object));
    expect(await methods.getAgent({ id: agent.id })).toMatchObject({
      description: 'Updated by the builder',
      tools: ['web_search', AgentCapabilities.agent_builder, 'calculator'],
    });
  });

  it('withholds a stored name the request filters block and still saves', async () => {
    const { built, agent } = await build({
      name: 'Bot sk-private-token',
      filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
    });

    const output = String(await built?.invoke({ id: agent.id, description: 'Updated' }));

    expect(JSON.parse(output)).toEqual({ id: agent.id, name: '', blocked_content: true });
    expect(output).not.toContain('sk-private-token');
    expect((await methods.getAgent({ id: agent.id }))?.description).toBe('Updated');
  });

  it('is not built when toolApproval denies it or turns approval off without allowing it', async () => {
    for (const toolApproval of [
      { enabled: true, deny: [UPDATE_AGENT_TOOL_NAME] },
      { enabled: true, mode: 'dontAsk' },
      { enabled: false },
    ]) {
      await expect(build({ toolApproval }).then(({ built }) => built)).resolves.toBeNull();
    }
    await expect(
      build({ toolApproval: { enabled: false, allow: [UPDATE_AGENT_TOOL_NAME] } }).then(
        ({ built }) => built,
      ),
    ).resolves.toMatchObject({ name: UPDATE_AGENT_TOOL_NAME });
  });

  it('returns agent_changed, not unavailable, when the agent changed after the read', async () => {
    const { built, agent, updateForRequest } = await build();
    const save = updateForRequest.getMockImplementation();
    if (!save) throw new Error('Missing update implementation');
    updateForRequest.mockImplementationOnce(async (request, authorized, input) => {
      await methods.updateAgent({ id: agent.id }, { tools: ['web_search'] });
      return save(request, authorized, input);
    });

    const output = await built?.invoke({ id: agent.id, add_tools: ['calculator'] });

    expect(JSON.parse(String(output))).toEqual({ error: { code: 'agent_changed' } });
    expect((await methods.getAgent({ id: agent.id }))?.tools).toEqual(['web_search']);
  });

  it('refuses removing the builder from the agent that runs it', async () => {
    const { built, agent, updateForRequest } = await build();

    const output = await built?.invoke({
      id: agent.id,
      remove_tools: [AgentCapabilities.agent_builder],
    });

    expect(JSON.parse(String(output))).toEqual({
      error: {
        code: 'agent_builder_removal_not_allowed',
        details: { tools: [AgentCapabilities.agent_builder] },
      },
    });
    expect(updateForRequest).not.toHaveBeenCalled();
    expect((await methods.getAgent({ id: agent.id }))?.tools).toContain(
      AgentCapabilities.agent_builder,
    );
  });

  it('refuses an unlisted field at run time instead of stripping it', async () => {
    const { built, agent } = await build();

    const output = await built?.invoke({ id: agent.id, name: 'Renamed' });

    expect(JSON.parse(String(output))).toEqual({
      error: { code: 'field_not_allowed', details: { fields: ['name'] } },
    });
    expect((await methods.getAgent({ id: agent.id }))?.name).toBe('Agent');
  });

  it('is not built when the config lists only create', async () => {
    const builder = { create: { fields: ['provider', 'model'] } };
    await expect(build({ builder }).then(({ built }) => built)).resolves.toBeNull();
  });

  it('is not built when the role lacks AGENTS CREATE', async () => {
    await expect(build({ create: false }).then(({ built }) => built)).resolves.toBeNull();
  });
});
