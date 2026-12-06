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
  CREATE_AGENT_TOOL_NAME,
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
} from './builder';
import type { CreateAgentDeps, CreateAgentResult } from './creates';
import type { ServerRequest } from '~/types';
import {
  getBuilderAgent,
  listBuilderAgents,
  getAgentProviders,
  createBuilderAgent,
  GET_AGENT_TOOL_NAME,
  createAgentModelLookup,
  LIST_AGENTS_TOOL_NAME,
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
} from './builder';
import { markToolApprovalAllowAlways, recordToolApprovalAllows } from './hitl/allow';
import { buildToolApprovalPayload } from './hitl/__fixtures__/approval';
import { generateCapabilityCheck } from '~/middleware/capabilities';
import { AccessControlService } from '~/acl/accessControlService';
import { createAgent, toCreatedAgent } from './creates';
import { applyDeferredToolLoading } from './deferral';
import { validateAgentModel } from './validation';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

type AgentRecord = IAgent & { _id: Types.ObjectId };

/** What the agent panel offers in these tests: `gpt-4o` on `openAI`. */
const offeredModels = async (provider: string) => (provider === 'openAI' ? ['gpt-4o'] : null);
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
    getAgent: async (agentId) =>
      (await methods.getAgent({ id: agentId })) as AgentBuilderAgent | null,
    hasCapability: (user, capability) =>
      hasCapability({ id: user.id, role: user.role ?? '', tenantId: user.tenantId }, capability),
    checkPermission: (params) =>
      acl.checkPermission({ ...params, resourceId: params.resourceId as Types.ObjectId }),
    findAccessibleResources: (params) => acl.findAccessibleResources(params),
    getListAgentsByAccess: (params) => methods.getListAgentsByAccess(params),
    createAgent: () => Promise.reject(new Error('createAgent is bound per user')),
    getAgentModels: offeredModels,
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
    getCachedTools: async () => ({ web_search: true }),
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

const countAgents = () => mongoose.models.Agent.countDocuments();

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
    const getAgentModels = createAgentModelLookup({ config: {} } as ServerRequest, modelLookupDeps);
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

  it('lists the panel endpoints without assistants and agents', () => {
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
    const getAgentModels = createAgentModelLookup({ config } as ServerRequest, {
      getEndpointsConfig,
      getEndpointModels,
    });
    return { getAgentModels, getEndpointsConfig, getEndpointModels };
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
    expect([...AGENT_BUILDER_WRITE_TOOL_NAMES]).toEqual([CREATE_AGENT_TOOL_NAME]);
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
      expect(agent.toolDefinitions.map((def) => def.name)).toEqual([
        LIST_AGENTS_TOOL_NAME,
        GET_AGENT_TOOL_NAME,
      ]);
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

    expect(result.toolNames).toEqual([
      LIST_AGENTS_TOOL_NAME,
      GET_AGENT_TOOL_NAME,
      CREATE_AGENT_TOOL_NAME,
    ]);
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
        deps: {
          ...deps,
          ...modelLookupDeps,
          createAgent: () => Promise.reject(new Error('not a write tool')),
        },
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
        ...modelLookupDeps,
        createAgent: jest.fn(),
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
      deps: { ...deps, ...modelLookupDeps, createAgent: createForRequest },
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
