import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  logger,
  createMethods,
  createModels,
  migrateAgentMCPGrants,
} from '@librechat/data-schemas';
import {
  Constants,
  ErrorTypes,
  Permissions,
  PrincipalType,
  ResourceType,
  EToolResources,
  PermissionBits,
  PermissionTypes,
  actionDelimiter,
  isAgentToolResourceKey,
  InstructionsPromptErrorCode,
} from 'librechat-data-provider';
import type { AppConfig, IRole, IUser } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type {
  UpdatedAgent,
  UpdatableAgent,
  UpdateAgentDeps,
  UpdateAgentResult,
  UpdateAgentContext,
  AgentUpdateHandlerDeps,
  AgentManagementUpdateDeps,
} from './updates';
import type { AgentToolAuthorization } from './authorizeTools';
import type { AuthorizedAgent } from './access';
import {
  updateAgent,
  toUpdatableAgent,
  createAgentUpdateHandler,
  updateAgentErrorResponse,
  createAgentManagementUpdateHandler,
} from './updates';
import { legacyActionDomainEncode, loadAgentActionSets } from '~/actions/update';
import { authorizeAgent, createAgentAccessMiddleware } from './access';
import { ServerConfigsDB } from '~/mcp/registry/db/ServerConfigsDB';
import { authorizeAgentTools } from './authorizeTools';
import { prepareDuplicateMCP } from './duplicateMCP';
import { authorizeAgentRestore } from './restore';

jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
  };
});

type Methods = ReturnType<typeof createMethods>;

let mongod: MongoMemoryServer;
let methods: Methods;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  createModels(mongoose);
  methods = createMethods(mongoose);
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await mongoose.models.Agent.deleteMany({});
});

const ownerId = new Types.ObjectId().toString();
const owner = { id: ownerId, role: 'USER', tenantId: 'tenant-a' };

async function saveAgent(fields: Record<string, unknown> = {}): Promise<UpdatableAgent> {
  const stored = await methods.createAgent({
    id: `agent_${new Types.ObjectId().toString()}`,
    name: 'Saved Agent',
    provider: 'openAI',
    model: 'gpt-5',
    author: new Types.ObjectId(ownerId),
    tools: [],
    ...fields,
  });
  return toUpdatableAgent(stored) as UpdatableAgent;
}

/** The version-count loader the side-panel PATCH route authorizes with. */
const loadAgent = (id: string) => methods.getAgentWithVersionCount({ id }).then(toUpdatableAgent);

async function authorize(
  agentId: string,
  getAgent: (id: string) => Promise<UpdatableAgent | null> = loadAgent,
): Promise<AuthorizedAgent<'EDIT', UpdatableAgent>> {
  const result = await authorizeAgent(
    { user: owner, agentId, required: 'EDIT' },
    { getAgent, hasCapability: async () => false, checkPermission: async () => true },
  );
  if (!result.ok) {
    throw new Error(`expected an authorization, got ${result.error.code}`);
  }
  return result.value;
}

function makeDeps(overrides: Partial<UpdateAgentDeps> = {}): UpdateAgentDeps {
  return {
    updateAgent: jest.fn((search, updateData, options) =>
      methods.updateAgent(search, updateData, options).then(toUpdatableAgent),
    ),
    getFiles: (filter, sort, select) =>
      methods.getFiles(
        filter,
        sort as Parameters<Methods['getFiles']>[1],
        select as Parameters<Methods['getFiles']>[2],
      ),
    checkPlugins: async () => null,
    pruneToolResourceFileIds: jest.fn().mockResolvedValue(0),
    replaceSubagentGraphAgentId: (subagents) => subagents,
    classifyAgentReferences: async (agentIds) => {
      const found = await methods.getAgents({ id: { $in: agentIds } });
      const foundIds = new Set(found.map((agent) => agent.id));
      return { missing: agentIds.filter((id) => !foundIds.has(id)), unauthorized: [] };
    },
    checkSubagentReferences: jest.fn().mockResolvedValue(null),
    instructionsPromptAccess: {
      validateLinkWrite: jest.fn().mockResolvedValue({ ok: true }),
      presentForEditor: jest.fn(async ({ agent }) => agent),
    },
    getCachedTools: jest.fn().mockResolvedValue({ web_search: true }),
    resolveConfigServers: jest.fn().mockResolvedValue(undefined),
    canUseMCPServers: jest.fn().mockResolvedValue(true),
    filterAuthorizedTools: jest.fn(async ({ tools }) => tools),
    attachOwnerContacts: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeContext(
  deps: UpdateAgentDeps = makeDeps(),
  config?: Partial<AppConfig>,
): UpdateAgentContext {
  return { user: owner, config: config as AppConfig | undefined, deps };
}

function expectRefusal(result: UpdateAgentResult) {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error('expected a refusal');
  }
  return { error: result.error, response: updateAgentErrorResponse(result.error) };
}

const storedName = async (id: string) => (await methods.getAgent({ id }))?.name;

it('can keep or remove admin-hidden tools but cannot add one through an edit', async () => {
  const { id } = await saveAgent({ tools: ['calculator', 'google'] });
  const result = await updateAgent(
    await authorize(id),
    { tools: ['calculator', 'ask_user_question', 'open_weather'] },
    makeContext(makeDeps(), { includedTools: ['open_weather'] }),
  );
  expect(result.ok).toBe(true);
  expect(await methods.getAgent({ id })).toMatchObject({ tools: ['calculator', 'open_weather'] });
});

describe('legacy MCP grants', () => {
  it.each(['tool save', 'restore'])(
    'persists the newly authorized grant before migration after a %s',
    async (operation) => {
      const db = mongoose.connection.db!;
      const author = new Types.ObjectId(ownerId);
      const viewer = new Types.ObjectId();
      const legacy = `legacy-${new Types.ObjectId().toString()}`;
      const added = `added-${new Types.ObjectId().toString()}`;
      const tools = [legacy, added].map((name) => `search${Constants.mcp_delimiter}${name}`);
      const saved = await saveAgent({ tools: [tools[0]], mcpServerNames: [legacy] });
      const { id } = saved;
      const [current] = await methods.getAgents({ id });
      const { insertedIds } = await db.collection('mcpservers').insertMany(
        [legacy, added].map((serverName) => ({
          serverName,
          config: { type: 'sse', url: 'https://example.com/mcp' },
        })),
      );
      await db
        .collection('users')
        .updateOne(
          { _id: author },
          { $set: { role: 'USER' }, $setOnInsert: { email: `${author}@example.com` } },
          { upsert: true },
        );
      await db.collection('aclentries').insertMany([
        ...Object.values(insertedIds).map((resourceId) => ({
          resourceId,
          resourceType: ResourceType.MCPSERVER,
          principalType: PrincipalType.USER,
          principalId: author,
          permBits: PermissionBits.VIEW,
        })),
        {
          resourceId: current._id,
          resourceType: ResourceType.AGENT,
          principalType: PrincipalType.USER,
          principalId: viewer,
          permBits: PermissionBits.VIEW,
        },
      ]);
      const registry = new ServerConfigsDB(mongoose);
      const filter = (
        request: Omit<AgentToolAuthorization, 'userId' | 'availableTools' | 'configServers'>,
      ) =>
        authorizeAgentTools(
          { ...request, userId: ownerId, availableTools: {} },
          {
            getAllServerConfigs: (userId) => registry.getAll(userId),
            canUseServers: async () => true,
          },
        );
      if (operation === 'restore') {
        await mongoose.models.Agent.updateOne({ id }, { $set: { 'versions.0.tools': tools } });
        const [snapshot] = await methods.getAgents({ id });
        const principals = await methods.getUserPrincipals({ userId: ownerId });
        const plan = await authorizeAgentRestore({
          userId: ownerId,
          pruneFiles: async () => 0,
          agent: snapshot,
          versionTools: snapshot.versions?.[0].tools,
          authorizeTools: filter,
          getPermissions: (type, ids) =>
            methods.getEffectivePermissionsForResources(principals, type, ids.map(String)),
        });
        await methods.revertAgentVersion({ id }, 0, plan);
      } else {
        const result = await updateAgent(
          await authorize(id),
          { tools },
          makeContext(makeDeps({ filterAuthorizedTools: filter })),
        );
        expect(result.ok).toBe(true);
      }

      const grant = { name: added, source: 'user', dbId: insertedIds[1].toString() };
      const before = await methods.getAgent({ id });
      expect(before).toMatchObject({ tools, mcpServerGrants: [grant] });
      expect(before?.mcpServerNames?.slice().sort()).toEqual([added, legacy]);
      const visible = await registry.getAll(viewer.toString());
      expect(visible[legacy]).toBeUndefined();
      expect(visible[added]).toMatchObject({ dbId: grant.dbId, consumeOnly: true });

      expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
        pending: 0,
        repairs: 1,
        updated: 1,
        skipped: 0,
      });
      expect((await methods.getAgent({ id }))?.mcpServerGrants).toEqual([
        grant,
        { name: legacy, source: 'user', dbId: insertedIds[0].toString() },
      ]);
    },
  );

  it.each(['owner save', 'limited editor save', 'restore'])(
    'leaves a retained server for migration after %s',
    async (operation) => {
      const db = mongoose.connection.db!;
      const author = new Types.ObjectId(operation === 'limited editor save' ? undefined : ownerId);
      const name = `docs-${new Types.ObjectId().toString()}`;
      const tool = `search${Constants.mcp_delimiter}${name}`;
      const users = db.collection('users');
      await users.updateOne(
        { _id: author },
        { $set: { role: 'USER' }, $setOnInsert: { email: `${author}@example.com` } },
        { upsert: true },
      );
      const server = await db.collection('mcpservers').insertOne({ serverName: name });
      await db.collection('aclentries').insertOne({
        resourceId: server.insertedId,
        resourceType: ResourceType.MCPSERVER,
        principalType: 'user',
        principalId: author,
        permBits: PermissionBits.VIEW,
      });
      const saved = await saveAgent({ author, tools: [tool], mcpServerNames: [name] });
      if (operation === 'restore') {
        const { id } = saved;
        // A historical grant in a snapshot is not a source of authority.
        await mongoose.models.Agent.updateOne(
          { id },
          {
            $set: { 'versions.0.mcpServerGrants': [{ name, source: 'config' }] },
          },
        );
        const [current] = await methods.getAgents({ id });
        const plan = await authorizeAgentRestore({
          userId: ownerId,
          pruneFiles: async () => 0,
          agent: current,
          versionTools: current.versions?.[0].tools,
          authorizeTools: (request) =>
            authorizeAgentTools(
              { ...request, userId: ownerId, availableTools: {} },
              {
                getAllServerConfigs: async () => ({
                  [name]: {
                    type: 'stdio',
                    command: 'unused',
                    args: [],
                    source: 'user',
                    dbId: server.insertedId.toString(),
                  },
                }),
                canUseServers: async () => true,
              },
            ),
          getPermissions: async () => new Map(),
        });
        await methods.revertAgentVersion({ id }, 0, plan);
      } else {
        const editor = operation === 'limited editor save';
        const deps = makeDeps({ canUseMCPServers: async () => !editor });
        const result = await updateAgent(
          await authorize(saved.id),
          { tools: editor ? ['web_search'] : [tool, 'web_search'] },
          makeContext(deps),
        );
        expect(result.ok).toBe(true);
      }
      const before = await methods.getAgent({ id: saved.id });
      expect(before?.tools).toContain(tool);
      expect(before?.mcpServerNames).toEqual([name]);
      expect(before?.mcpServerGrants).toBeUndefined();
      expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
        pending: 1,
        repairs: 0,
        updated: 1,
        skipped: 0,
      });
      expect((await methods.getAgent({ id: saved.id }))?.mcpServerGrants).toEqual([
        { name, source: 'user', dbId: server.insertedId.toString() },
      ]);
    },
  );
});

describe('server names a migration leaves without a grant', () => {
  const canUseServers = async () => true;

  /** A migrated agent of another author, on a server that author could not use at the time. */
  async function seedDenied() {
    const db = mongoose.connection.db!;
    const [author, sharer, viewer] = Array.from({ length: 3 }, () => new Types.ObjectId());
    const name = `docs-${author}`;
    const tool = `search${Constants.mcp_delimiter}${name}`;
    for (const _id of [author, sharer, viewer, new Types.ObjectId(ownerId)]) {
      await db
        .collection('users')
        .updateOne(
          { _id },
          { $set: { role: 'USER' }, $setOnInsert: { email: `${_id}@example.com` } },
          { upsert: true },
        );
    }
    const { insertedId: serverId } = await db.collection('mcpservers').insertOne({
      serverName: name,
      config: { type: 'sse', url: 'https://example.com/mcp' },
    });
    const allow = (resourceType: ResourceType, resourceId: unknown, principalId: Types.ObjectId) =>
      db.collection('aclentries').insertOne({
        resourceId,
        resourceType,
        principalId,
        principalType: PrincipalType.USER,
        permBits: PermissionBits.VIEW,
      });
    const saved = await saveAgent({ author, tools: [tool], mcpServerNames: [name] });
    const [stored] = await methods.getAgents({ id: saved.id });
    await allow(ResourceType.AGENT, stored._id, viewer);
    await migrateAgentMCPGrants(mongoose.connection);
    return { name, tool, author, sharer, viewer, serverId, allow, id: saved.id };
  }

  it('gives no access through lookup, copy or restore until a rerun adds the grant', async () => {
    const { name, tool, author, sharer, viewer, serverId, allow, id } = await seedDenied();
    const registry = new ServerConfigsDB(mongoose);
    const authorizeFor =
      (userId: string) =>
      (request: Omit<AgentToolAuthorization, 'userId' | 'availableTools' | 'configServers'>) =>
        authorizeAgentTools(
          { ...request, userId, availableTools: {} },
          { canUseServers, getAllServerConfigs: (user) => registry.getAll(user) },
        );
    const expectNoAccess = async () => {
      expect(await methods.getAgent({ id })).toMatchObject({
        mcpServerNames: [name],
        mcpServerGrants: [],
      });
      expect(await registry.get(name, viewer.toString())).toBeUndefined();
      expect((await registry.getAll(viewer.toString()))[name]).toBeUndefined();
    };
    await expectNoAccess();
    /** The owner's own access does not turn the name into a grant either. */
    await allow(ResourceType.MCPSERVER, serverId, author);
    await expectNoAccess();

    const [current] = await methods.getAgents({ id });
    const copy = await prepareDuplicateMCP({ tools: [tool] }, current, {
      getCachedTools: async () => ({}),
      resolveConfigServers: async () => undefined,
      filterAuthorizedTools: authorizeFor(viewer.toString()),
    });
    expect(copy).toEqual({ tools: [], mcpServerNames: [], mcpServerGrants: [] });

    /** The restorer reaches the server, but only through another agent. */
    const other = await saveAgent({
      author: sharer,
      tools: [tool],
      mcpServerNames: [name],
      mcpServerGrants: [{ name, source: 'user', dbId: serverId.toString() }],
    });
    const [shared] = await methods.getAgents({ id: other.id });
    await allow(ResourceType.MCPSERVER, serverId, sharer);
    await allow(ResourceType.AGENT, shared._id, new Types.ObjectId(ownerId));
    expect(await registry.get(name, ownerId)).toMatchObject({ consumeOnly: true });
    const plan = await authorizeAgentRestore({
      agent: current,
      userId: ownerId,
      versionTools: [tool],
      pruneFiles: async () => 0,
      authorizeTools: authorizeFor(ownerId),
      getPermissions: async () => new Map(),
    });
    expect(plan).toMatchObject({ tools: [tool], mcpServerNames: [name], mcpServerGrants: [] });
    await methods.revertAgentVersion({ id }, 0, plan);
    await expectNoAccess();

    expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({ repairs: 1 });
    expect(await registry.get(name, viewer.toString())).toMatchObject({ consumeOnly: true });
  });

  it('keeps a librechat.yaml server on the next save, even while it cannot be looked up', async () => {
    const tool = `search${Constants.mcp_delimiter}yaml-docs`;
    const saved = await saveAgent({ tools: [tool], mcpServerNames: ['yaml-docs'] });
    await migrateAgentMCPGrants(mongoose.connection);
    const deps = makeDeps({
      filterAuthorizedTools: ({ configServers: _, ...request }) =>
        authorizeAgentTools(
          { ...request, userId: ownerId, availableTools: { web_search: true } },
          {
            canUseServers,
            getAllServerConfigs: async () => {
              throw new Error('registry unavailable');
            },
          },
        ),
    });
    const tools = [tool, 'web_search'];
    const result = await updateAgent(await authorize(saved.id), { tools }, makeContext(deps));
    expect(result.ok).toBe(true);
    expect(await methods.getAgent({ id: saved.id })).toMatchObject({
      tools,
      mcpServerNames: ['yaml-docs'],
      mcpServerGrants: [],
    });
  });
});

describe('restoring a version of an agent with attached files', () => {
  it('keeps the file resource names a version lists and still drops an unknown tool', async () => {
    const resources = Object.values(EToolResources).filter(isAgentToolResourceKey);
    const { id } = await saveAgent();
    for (const tool_resource of resources) {
      await methods.addAgentResourceFile({
        agent_id: id,
        tool_resource,
        file_id: `file-${tool_resource}`,
        updatingUserId: ownerId,
      });
    }
    await methods.updateAgent({ id }, { name: 'With files' }, { updatingUserId: ownerId });
    await mongoose.models.Agent.updateOne({ id }, { $push: { 'versions.1.tools': 'unlisted' } });
    const [current] = await methods.getAgents({ id });

    const plan = await authorizeAgentRestore({
      userId: ownerId,
      pruneFiles: async () => 0,
      agent: current,
      versionTools: current.versions?.[1].tools,
      versionToolResources: current.versions?.[1].tool_resources,
      authorizeTools: (request) =>
        authorizeAgentTools(
          { ...request, userId: ownerId, availableTools: {} },
          { getAllServerConfigs: async () => ({}), canUseServers: async () => true },
        ),
      getPermissions: async () => new Map(),
    });
    const restored = await methods.revertAgentVersion({ id }, 1, plan);

    expect(resources).toContain(EToolResources.context);
    expect(restored.tools).toEqual(resources);
  });
});

describe('updateAgent service', () => {
  it('clears a step override only on explicit null and restores the inherited limit from history', async () => {
    const { id } = await saveAgent({ recursion_limit: 27 });
    const write = async (data: Record<string, unknown>) => {
      const result = await updateAgent(await authorize(id), data, makeContext());
      expect(result.ok).toBe(true);
      return mongoose.models.Agent.collection.findOne({ id });
    };

    expect(await write({ name: 'Renamed' })).toHaveProperty('recursion_limit', 27);
    const cleared = await write({ recursion_limit: null });
    expect(cleared).not.toHaveProperty('recursion_limit');
    expect(cleared?.versions.at(-1)).not.toHaveProperty('recursion_limit');
    await write({ recursion_limit: 1 });
    await methods.revertAgentVersion({ id }, 2);
    expect(await mongoose.models.Agent.collection.findOne({ id })).not.toHaveProperty(
      'recursion_limit',
    );
  });

  it('saves the update on the authorized agent with one agent read', async () => {
    const saved = await saveAgent();
    const getAgentSpy = jest.spyOn(methods, 'getAgent');
    const getAgentWithVersionCountSpy = jest.spyOn(methods, 'getAgentWithVersionCount');
    const authorized = await authorize(saved.id);
    const deps = makeDeps();

    const result = await updateAgent(authorized, { name: 'Renamed' }, makeContext(deps));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ id: saved.id, name: 'Renamed', author: ownerId });
    expect(result.value.version).toBe(2);
    expect(getAgentWithVersionCountSpy).toHaveBeenCalledTimes(1);
    expect(getAgentSpy).not.toHaveBeenCalled();
    expect(deps.updateAgent).toHaveBeenCalledWith(
      { id: saved.id },
      expect.objectContaining({ name: 'Renamed' }),
      { updatingUserId: ownerId, expectedMCPAccess: { names: [], updatedAt: saved.updatedAt } },
    );
    expect(deps.attachOwnerContacts).toHaveBeenCalledWith([result.value]);
    expect(deps.instructionsPromptAccess.presentForEditor).toHaveBeenCalledWith({
      user: owner,
      agent: result.value,
    });
    await expect(storedName(saved.id)).resolves.toBe('Renamed');
    getAgentSpy.mockRestore();
    getAgentWithVersionCountSpy.mockRestore();
  });

  it('asks about new plugins only, with the author of the agent', async () => {
    const author = new Types.ObjectId();
    const kept = { id: 'kept', version: 1 };
    const saved = await saveAgent({ author, plugins: [kept] });
    const checkPlugins = jest.fn(async () => null);
    const editor = { userId: ownerId, role: owner.role, idOnTheSource: undefined };
    const save = async (plugins: { id: string; version: number }[], config = {}) =>
      updateAgent(
        await authorize(saved.id),
        { name: 'Renamed', plugins },
        makeContext(makeDeps({ checkPlugins }), config),
      );

    expect(await save([kept])).toMatchObject({ ok: true });
    expect(checkPlugins).not.toHaveBeenCalled();
    const next = [
      { ...kept, version: 2 },
      { id: 'added', version: 1 },
    ];
    expect(await save([kept, next[1]])).toMatchObject({ ok: true });
    expect(checkPlugins).toHaveBeenLastCalledWith([next[1]], editor, author.toString());
    expect(await save(next)).toMatchObject({ ok: true, value: { plugins: next } });
    expect(checkPlugins).toHaveBeenLastCalledWith([next[0]], editor, author.toString());

    const few = { config: { agentPlugins: { library: { maxPerUser: 2 } } } };
    const third = { id: 'third', version: 1 };
    expect(expectRefusal(await save([...next, third], few)).response.status).toBe(400);
    expect(expectRefusal(await save([kept, kept])).error.code).toBe('invalid_request');
    expect(await save([])).toMatchObject({ ok: true, value: { plugins: [] } });
  });

  it.each([
    ['plugin_not_found', 404],
    ['plugin_version_conflict', 409],
    ['plugin_author_access', 400],
  ] as const)('refuses a plugin with %s', async (code, status) => {
    const saved = await saveAgent();
    const { error, response } = expectRefusal(
      await updateAgent(
        await authorize(saved.id),
        { name: 'Renamed', plugins: [{ id: 'one', version: 1 }] },
        makeContext(makeDeps({ checkPlugins: async () => code })),
      ),
    );
    expect(error.code).toBe(code);
    expect(response).toMatchObject({ status, body: { code } });
    await expect(storedName(saved.id)).resolves.toBe('Saved Agent');
  });

  it('hides the author from an editor who does not own the agent', async () => {
    const saved = await saveAgent({ author: new Types.ObjectId() });
    const result = await updateAgent(
      await authorize(saved.id),
      { description: 'Shared edit' },
      makeContext(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.author).toBeUndefined();
    expect(result.value.description).toBe('Shared edit');
  });

  it('returns the authorized agent without a write when the update is empty', async () => {
    const saved = await saveAgent();
    const deps = makeDeps();

    const result = await updateAgent(await authorize(saved.id), {}, makeContext(deps));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(deps.updateAgent).not.toHaveBeenCalled();
    expect(result.value).toMatchObject({ id: saved.id, name: 'Saved Agent', version: 1 });
  });

  it('records files changed between saves only when no version holds the current state', async () => {
    const files = (id: string) => ({ context: { file_ids: [id] } });
    const { id } = await saveAgent({ tools: ['context'] });
    const save = async () => {
      const result = await updateAgent(
        await authorize(id),
        {},
        { ...makeContext(), editorSave: true },
      );
      return result.ok && result.value.version;
    };
    expect(await save()).toBe(1);
    await mongoose.models.Agent.updateOne({ id }, { tool_resources: files('spring') });
    expect(await save()).toBe(2);
    expect(await save()).toBe(2);
    const agent = await methods.getAgent({ id }, {});
    expect(agent?.versions?.[0].tool_resources).toBeUndefined();
    expect(agent?.versions?.[1]).toMatchObject({ tool_resources: files('spring') });
    await mongoose.models.Agent.updateOne({ id }, { tool_resources: files('summer') });
    expect(await save()).toBe(3);
    await mongoose.models.Agent.updateOne({ id }, { tool_resources: files('spring') });
    expect(await save()).toBe(3);
  });

  it('reports a version count without the history when the loader returns the history', async () => {
    const saved = await saveAgent();
    const authorized = await authorize(saved.id, (id) =>
      methods.getAgent({ id }, {}).then(toUpdatableAgent),
    );

    const result = await updateAgent(authorized, {}, makeContext());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.version).toBe(1);
    expect(result.value).not.toHaveProperty('versions');
  });

  it('gives a saved write and an unchanged record the same version fields', async () => {
    const saved = await saveAgent();

    const written = await updateAgent(
      await authorize(saved.id),
      { name: 'Renamed' },
      makeContext(),
    );
    const unchanged = await updateAgent(await authorize(saved.id), {}, makeContext());

    expect(written.ok && unchanged.ok).toBe(true);
    if (!written.ok || !unchanged.ok) return;
    expect(written.value).not.toHaveProperty('versions');
    expect(unchanged.value).not.toHaveProperty('versions');
    expect(written.value.version).toBe(2);
    expect(unchanged.value.version).toBe(2);
    expect(Object.keys(written.value).sort()).toEqual(Object.keys(unchanged.value).sort());
  });

  it('returns invalid_request with the schema issues for a malformed payload', async () => {
    const saved = await saveAgent();
    const { error, response } = expectRefusal(
      await updateAgent(await authorize(saved.id), { tools: 'web_search' }, makeContext()),
    );

    expect(error.code).toBe('invalid_request');
    expect(response).toEqual({
      status: 400,
      body: { error: 'Invalid request data', details: expect.any(Array) },
    });
    await expect(storedName(saved.id)).resolves.toBe('Saved Agent');
  });

  it('returns code_environment_choices_exceeded above the configured machine limit', async () => {
    const saved = await saveAgent();
    const { error, response } = expectRefusal(
      await updateAgent(
        await authorize(saved.id),
        { name: 'Renamed', code_environment_ids: ['one', 'two'] },
        makeContext(makeDeps(), {
          endpoints: { agents: { statefulCodeSessions: { maxEnvironmentChoices: 1 } } },
        } as Partial<AppConfig>),
      ),
    );

    expect(error).toEqual({ code: 'code_environment_choices_exceeded', details: { maximum: 1 } });
    expect(response.status).toBe(400);
    await expect(storedName(saved.id)).resolves.toBe('Saved Agent');
  });

  it('returns the code-environment code when the deployment refuses the session scope', async () => {
    const saved = await saveAgent();
    const { error, response } = expectRefusal(
      await updateAgent(
        await authorize(saved.id),
        { stateful_code_sessions: true, stateful_code_environment: 'conversation' },
        makeContext(makeDeps(), {
          endpoints: { agents: { statefulCodeSessions: { allowedEnvironments: ['user'] } } },
        } as Partial<AppConfig>),
      ),
    );

    expect(error).toEqual({
      code: 'code_environment_not_allowed',
      details: { environment: 'conversation' },
    });
    expect(response.status).toBe(403);
  });

  it('returns content_filter_block for filtered instructions before saving', async () => {
    const saved = await saveAgent();
    const deps = makeDeps();
    const { error, response } = expectRefusal(
      await updateAgent(
        await authorize(saved.id),
        { instructions: 'Use sk-private-token for requests' },
        makeContext(deps, {
          filters: { agentInstructions: { pii: { starterPatterns: ['sk_prefix'] } } },
        } as Partial<AppConfig>),
      ),
    );

    expect(error.code).toBe('content_filter_block');
    expect(response).toEqual({
      status: 400,
      body: expect.objectContaining({ error: 'content_filter_block', field: 'instructions' }),
    });
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('returns edge_agents_missing and edge_agents_forbidden with the route bodies', async () => {
    const saved = await saveAgent();
    const hidden = await saveAgent({ author: new Types.ObjectId() });
    const forbiddenDeps = makeDeps({
      classifyAgentReferences: async (agentIds) => ({
        missing: [],
        unauthorized: agentIds.filter((id) => id === hidden.id),
      }),
    });

    const missing = expectRefusal(
      await updateAgent(
        await authorize(saved.id),
        { edges: [{ from: saved.id, to: 'agent_missing', edgeType: 'handoff' }] },
        makeContext(),
      ),
    );
    const forbidden = expectRefusal(
      await updateAgent(
        await authorize(saved.id),
        { edges: [{ from: '', to: hidden.id, edgeType: 'handoff' }] },
        makeContext(forbiddenDeps),
      ),
    );

    expect(missing.error).toEqual({
      code: 'edge_agents_missing',
      details: { agent_ids: ['agent_missing'] },
    });
    expect(missing.response).toEqual({
      status: 400,
      body: {
        error: 'One or more agents referenced in edges do not exist',
        agent_ids: ['agent_missing'],
      },
    });
    expect(forbidden.error).toEqual({
      code: 'edge_agents_forbidden',
      details: { agent_ids: [hidden.id] },
    });
    expect(forbidden.response).toEqual({
      status: 403,
      body: {
        error: 'You do not have access to one or more agents referenced in edges',
        agent_ids: [hidden.id],
      },
    });
  });

  it('returns subagent codes without allowing any missing reference', async () => {
    const saved = await saveAgent();
    const checkSubagentReferences = jest
      .fn()
      .mockResolvedValueOnce({ missing: ['agent_gone'], unauthorized: [] })
      .mockResolvedValueOnce({ missing: [], unauthorized: ['agent_private'] });
    const deps = makeDeps({ checkSubagentReferences });
    const authorized = await authorize(saved.id);

    const missing = expectRefusal(await updateAgent(authorized, {}, makeContext(deps)));
    const forbidden = expectRefusal(await updateAgent(authorized, {}, makeContext(deps)));

    expect(missing.error.code).toBe('subagent_agents_missing');
    expect(missing.response.status).toBe(400);
    expect(forbidden.error.code).toBe('subagent_agents_forbidden');
    expect(forbidden.response).toEqual({
      status: 403,
      body: {
        error: 'You do not have access to one or more agents referenced in subagents',
        agent_ids: ['agent_private'],
      },
    });
    expect([...(checkSubagentReferences.mock.calls[0][1] as Set<string>)]).toEqual([]);
  });

  it('returns instructions_prompt_rejected with the linked-prompt response', async () => {
    const saved = await saveAgent();
    const deps = makeDeps({
      instructionsPromptAccess: {
        validateLinkWrite: jest.fn().mockResolvedValue({
          ok: false,
          status: 403,
          code: InstructionsPromptErrorCode.FORBIDDEN,
        }),
        presentForEditor: jest.fn(async ({ agent }) => agent),
      },
    });

    const { error, response } = expectRefusal(
      await updateAgent(
        await authorize(saved.id),
        {
          instructionsPrompt: {
            source: 'native',
            groupId: new Types.ObjectId().toString(),
            selection: { type: 'production' },
          },
        },
        makeContext(deps),
      ),
    );

    expect(error.code).toBe('instructions_prompt_rejected');
    expect(response).toEqual({
      status: 403,
      body: {
        error: 'You do not have access to the selected prompt.',
        code: InstructionsPromptErrorCode.FORBIDDEN,
      },
    });
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('keeps saved MCP tools on another user’s agent when the editor lacks MCP access', async () => {
    const tool = 'lookup_mcp_pay';
    const saved = await saveAgent({
      author: new Types.ObjectId(),
      tools: [tool],
      mcpServerNames: ['pay'],
    });
    const deps = makeDeps({ canUseMCPServers: jest.fn().mockResolvedValue(false) });

    const result = await updateAgent(
      await authorize(saved.id),
      { tools: ['web_search'] },
      makeContext(deps),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.tools).toEqual(['web_search', tool]);
    expect(result.value.mcpServerNames).toEqual(['pay']);
    expect(deps.filterAuthorizedTools).not.toHaveBeenCalled();
  });

  it('throws persistence failures instead of returning a refusal', async () => {
    const saved = await saveAgent();
    const deps = makeDeps({ updateAgent: jest.fn().mockRejectedValue(new Error('db down')) });

    await expect(
      updateAgent(await authorize(saved.id), { name: 'Renamed' }, makeContext(deps)),
    ).rejects.toThrow('db down');
  });

  it('accepts only an EDIT authorization', async () => {
    const saved = await saveAgent();
    const viewOnly = await authorizeAgent(
      { user: owner, agentId: saved.id, required: 'VIEW' },
      {
        getAgent: loadAgent,
        hasCapability: async () => false,
        checkPermission: async () => true,
      },
    );
    if (!viewOnly.ok) {
      throw new Error('expected a VIEW authorization');
    }
    const forged = { agent: saved as UpdatableAgent };

    // @ts-expect-error A VIEW authorization does not satisfy AuthorizedAgent<'EDIT'>.
    const viewCall = () => updateAgent(viewOnly.value, {}, makeContext());
    // @ts-expect-error A plain `{ agent }` object is not an authorization.
    const forgedCall = () => updateAgent(forged, {}, makeContext());
    expect(viewCall).toEqual(expect.any(Function));
    expect(forgedCall).toEqual(expect.any(Function));
  });
});

const user = {
  id: new Types.ObjectId().toString(),
  tenantId: 'tenant-a',
  role: 'USER',
} as IUser & { role: string };
const objectId = new Types.ObjectId();
const existingAgent = {
  _id: objectId,
  id: 'agent-existing',
  name: 'Existing Agent',
  description: 'Keep this description',
  provider: 'openAI',
  model: 'gpt-5',
  version: 1,
  createdAt: new Date('2026-09-03T10:00:00.000Z'),
  updatedAt: new Date('2026-09-03T10:00:00.000Z'),
} as unknown as UpdatableAgent;
const updatedAgent = {
  ...existingAgent,
  name: 'Updated Agent',
  version: 2,
  versions: [{}, {}],
  updatedAt: new Date('2026-09-03T11:00:00.000Z'),
} as unknown as UpdatedAgent;

function updated(agent: UpdatedAgent = updatedAgent): UpdateAgentResult {
  return { ok: true, value: agent };
}

function makeRequest(overrides: Partial<Request> = {}): Request {
  return {
    user,
    params: { id: existingAgent.id },
    body: { name: updatedAgent.name },
    ...overrides,
  } as Request;
}

function makeResponse(): Response {
  const response = {} as Response;
  response.status = jest.fn(() => response);
  response.json = jest.fn(() => response);
  return response;
}

function makeManagementDeps(
  overrides: Partial<AgentManagementUpdateDeps> = {},
): AgentManagementUpdateDeps {
  return {
    getRoleByName: jest.fn().mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
        },
      },
    } as IRole),
    getAgentWithVersionCount: jest.fn().mockResolvedValue(existingAgent),
    checkPermission: jest.fn().mockResolvedValue(true),
    hasCapability: jest.fn().mockResolvedValue(false),
    updateAgent: jest.fn().mockResolvedValue(updated()),
    ...overrides,
  };
}

describe('Agent Management update handler', () => {
  it('returns success for an unrelated update without truncating legacy oversized options', async () => {
    const tool_options = { ['q' + '_mcp_z'.repeat(4000)]: { approval_mode: 'ask' as const } };
    const stored = { ...existingAgent, tool_options } as unknown as UpdatedAgent;
    const deps = makeManagementDeps({
      getAgentWithVersionCount: jest.fn().mockResolvedValue(stored),
      updateAgent: jest.fn(async (_req, _authorized, input) => {
        stored.name = (input as { name: string }).name;
        return updated(stored);
      }),
    });
    const response = makeResponse();
    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);
    expect(stored.name).toBe(updatedAgent.name);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ name: updatedAgent.name, tool_options }),
    );
    expect(stored.tool_options).toEqual(tool_options);
  });

  it('delegates a partial update and returns the management projection', async () => {
    const deps = makeManagementDeps();
    const request = makeRequest();
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(request, response);

    expect(deps.getAgentWithVersionCount).toHaveBeenCalledWith({
      id: existingAgent.id,
      tenantId: user.tenantId,
    });
    expect(deps.checkPermission).toHaveBeenCalledWith({
      userId: user.id,
      role: user.role,
      resourceType: ResourceType.AGENT,
      resourceId: objectId,
      requiredPermission: PermissionBits.EDIT,
    });
    expect(deps.updateAgent).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ agent: existingAgent }),
      { name: 'Updated Agent' },
    );
    expect(request.body).toEqual({ name: 'Updated Agent' });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({
        id: existingAgent.id,
        name: 'Updated Agent',
        description: existingAgent.description,
        provider: existingAgent.provider,
        model: existingAgent.model,
        version: 2,
        createdAt: '2026-09-03T10:00:00.000Z',
        updatedAt: '2026-09-03T11:00:00.000Z',
      }),
    );
  });

  it('rejects caller-supplied ownership and tenant fields before updating', async () => {
    const deps = makeManagementDeps();
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(
      makeRequest({ body: { name: 'Updated Agent', tenantId: 'tenant-b', author: user.id } }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'invalid_request' }) }),
    );
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('requires the same AGENTS USE and CREATE permissions as browser updates', async () => {
    const deps = makeManagementDeps({
      getRoleByName: jest.fn().mockResolvedValue({
        permissions: {
          [PermissionTypes.AGENTS]: {
            [Permissions.USE]: true,
            [Permissions.CREATE]: false,
          },
        },
      } as never),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(403);
    expect(deps.getAgentWithVersionCount).not.toHaveBeenCalled();
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('fails closed without a tenant-bound authenticated user', async () => {
    const deps = makeManagementDeps();
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(
      makeRequest({ user: { ...user, tenantId: undefined } as IUser }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(403);
    expect(deps.getRoleByName).not.toHaveBeenCalled();
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('does not disclose an Agent outside the authenticated tenant', async () => {
    const deps = makeManagementDeps({
      getAgentWithVersionCount: jest.fn().mockResolvedValue(null),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(404);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'not_found', message: 'Agent not found' },
    });
    expect(deps.checkPermission).not.toHaveBeenCalled();
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('requires EDIT permission on the tenant-scoped Agent', async () => {
    const deps = makeManagementDeps({ checkPermission: jest.fn().mockResolvedValue(false) });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(403);
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('preserves the existing manage-agents capability bypass', async () => {
    const deps = makeManagementDeps({
      hasCapability: jest.fn().mockResolvedValue(true),
      checkPermission: jest.fn().mockResolvedValue(false),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(deps.checkPermission).not.toHaveBeenCalled();
    expect(deps.updateAgent).toHaveBeenCalled();
  });

  it.each([
    [{ code: 'invalid_request' as const, details: [] }, 400, 'invalid_request'],
    [
      { code: 'edge_agents_forbidden' as const, details: { agent_ids: ['a'] } },
      403,
      'permission_denied',
    ],
    [
      { code: 'subagent_agents_missing' as const, details: { agent_ids: ['a'] } },
      400,
      'invalid_request',
    ],
  ])('maps the %o refusal to the management error contract', async (error, status, code) => {
    const deps = makeManagementDeps({
      updateAgent: jest.fn().mockResolvedValue({ ok: false, error }),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(status);
    expect(response.json).toHaveBeenCalledWith({ error: expect.objectContaining({ code }) });
  });

  it('maps an approved update conflict to the stable management error contract', async () => {
    const conflict = Object.assign(new Error('version detail'), {
      name: 'AgentRevisionConflictError',
      statusCode: 409,
    });
    const deps = makeManagementDeps({ updateAgent: jest.fn().mockRejectedValue(conflict) });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'conflict', message: 'Resource conflict' },
    });
  });

  it('maps an unapproved thrown 409 to internal_error', async () => {
    const deps = makeManagementDeps({
      updateAgent: jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('version detail'), { statusCode: 409 })),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
  });

  it('reports an agent updated after authorization as a 409 conflict', async () => {
    const saved = await saveAgent();
    const changedAt = new Date(Date.now() + 60_000);
    const serviceDeps = makeDeps({
      updateAgent: async (search, updateData, options) => {
        await mongoose.models.Agent.collection.updateOne(
          { id: saved.id },
          { $set: { updatedAt: changedAt } },
        );
        return methods.updateAgent(search, updateData, options).then(toUpdatableAgent);
      },
    });
    const deps = makeManagementDeps({
      getAgentWithVersionCount: jest.fn(({ id }) => loadAgent(id)),
      updateAgent: (_req, authorized, input) =>
        updateAgent(authorized, input, makeContext(serviceDeps)),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(
      makeRequest({
        user: owner as unknown as IUser,
        params: { id: saved.id },
        body: { name: 'Renamed' },
      }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'conflict', message: 'Resource conflict' },
    });
    const current = await mongoose.models.Agent.collection.findOne({ id: saved.id });
    expect(current?.name).toBe(saved.name);
    expect(current?.updatedAt).toEqual(changedAt);
  });

  it('reports an agent deleted before the write as a 409 conflict', async () => {
    const saved = await saveAgent();
    const serviceDeps = makeDeps({
      updateAgent: async (search, updateData, options) => {
        await mongoose.models.Agent.deleteOne({ id: saved.id });
        return methods.updateAgent(search, updateData, options).then(toUpdatableAgent);
      },
    });
    const deps = makeManagementDeps({
      getAgentWithVersionCount: jest.fn(({ id }) => loadAgent(id)),
      updateAgent: (_req, authorized, input) =>
        updateAgent(authorized, input, makeContext(serviceDeps)),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(
      makeRequest({
        user: owner as unknown as IUser,
        params: { id: saved.id },
        body: { name: 'Renamed' },
      }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'conflict', message: 'Resource conflict' },
    });
    expect(await methods.getAgent({ id: saved.id })).toBeNull();
  });

  it('does not expose errors thrown by the shared update flow', async () => {
    const deps = makeManagementDeps({
      updateAgent: jest.fn().mockRejectedValue(new Error('database connection secret')),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
  });

  it('reads the agent once and saves through the update service', async () => {
    const saved = await saveAgent({ tenantId: user.tenantId });
    const getAgentSpy = jest.spyOn(methods, 'getAgent');
    const getAgentWithVersionCountSpy = jest.spyOn(methods, 'getAgentWithVersionCount');
    const deps = makeManagementDeps({
      getAgentWithVersionCount: (search) =>
        methods.getAgentWithVersionCount(search).then(toUpdatableAgent),
      updateAgent: (_req, authorized, input) =>
        updateAgent(authorized, input, { user, deps: makeDeps() }),
    });
    const response = makeResponse();

    await createAgentManagementUpdateHandler(deps)(
      makeRequest({ params: { id: saved.id }, body: { name: 'Managed Rename' } }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ id: saved.id, name: 'Managed Rename', version: 2 }),
    );
    expect(getAgentWithVersionCountSpy).toHaveBeenCalledTimes(1);
    expect(getAgentSpy).not.toHaveBeenCalled();
    await expect(storedName(saved.id)).resolves.toBe('Managed Rename');
    getAgentSpy.mockRestore();
    getAgentWithVersionCountSpy.mockRestore();
  });
});

it.each([false, true])(
  'updates project the saved graph enablement choice after commit: %s',
  async (graphsEnabled) => {
    const subagents = {
      enabled: false,
      graphsEnabled,
      shareFiles: true,
      allowSelf: false,
      agent_ids: [],
      graphs: [
        {
          type: 'review',
          name: 'Review',
          description: 'Review work',
          agent_ids: ['member'],
          edges: [],
          entry_agent_id: 'member',
          result_agent_id: 'member',
        },
      ],
    };
    const deps = makeManagementDeps({
      updateAgent: jest
        .fn()
        .mockResolvedValue(updated({ ...updatedAgent, subagents } as unknown as UpdatedAgent)),
    });
    const request = makeRequest({ body: { subagents } });
    const response = makeResponse();
    await createAgentManagementUpdateHandler(deps)(request, response);
    expect(deps.updateAgent).toHaveBeenCalledTimes(1);
    expect(request.body.subagents).toEqual(subagents);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.status).not.toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ id: existingAgent.id, subagents }),
    );
  },
);

describe('side-panel update handler', () => {
  async function runPanel(
    agentId: string,
    body: unknown,
    deps: AgentUpdateHandlerDeps = {
      updateAgent: (_req, authorized, input) => updateAgent(authorized, input, makeContext()),
    },
  ) {
    const getAgent = jest.fn(loadAgent);
    const middleware = createAgentAccessMiddleware(
      { requiredPermission: PermissionBits.EDIT, includeVersionCount: true },
      {
        getAgent: jest.fn(),
        getAgentWithVersionCount: getAgent,
        hasCapability: async () => false,
        checkPermission: async () => true,
      },
    );
    const req = { params: { id: agentId }, user: owner, body } as unknown as Request;
    const res = makeResponse();
    await middleware(req as never, res, () => createAgentUpdateHandler(deps)(req, res));
    return { res, getAgent };
  }

  it('saves the agent the middleware loaded, with one read', async () => {
    const saved = await saveAgent();
    const { res, getAgent } = await runPanel(saved.id, { name: 'Renamed' });

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ id: saved.id, name: 'Renamed', version: 2 }),
    );
    expect(getAgent).toHaveBeenCalledTimes(1);
  });

  it('sends the mapped body for a refusal', async () => {
    const saved = await saveAgent();
    const { res } = await runPanel(saved.id, { edges: [{ from: saved.id, to: 'agent_gone' }] });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'One or more agents referenced in edges do not exist',
      agent_ids: ['agent_gone'],
    });
  });

  it('sends the full validation issues but logs only their codes and fields', async () => {
    const marker = 'graph-type-marker-9c2e';
    const saved = await saveAgent();
    const errorLog = logger.error as jest.Mock;
    errorLog.mockClear();
    const { res } = await runPanel(saved.id, {
      subagents: {
        enabled: true,
        graphs: [
          {
            type: marker,
            name: 'Team',
            description: 'A team',
            agent_ids: ['agent_a', 'agent_a'],
            edges: [],
            entry_agent_id: 'agent_a',
            result_agent_id: 'agent_a',
          },
        ],
      },
    });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(JSON.stringify((res.json as jest.Mock).mock.calls)).toContain(marker);
    expect(errorLog).toHaveBeenCalledWith('[/Agents/:id] Validation error', {
      issues: [{ code: 'custom', field: 'subagents' }],
    });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(marker);
    expect((await methods.getAgent({ id: saved.id }))?.subagents).toBeUndefined();
  });

  it('sends 404 when no EDIT authorization reached the handler', async () => {
    const res = makeResponse();
    const deps = { updateAgent: jest.fn() };

    await createAgentUpdateHandler(deps)(
      { params: { id: 'agent_x' }, body: {} } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Not Found',
      message: 'agent not found',
      type: ErrorTypes.AGENT_NOT_FOUND,
    });
    expect(deps.updateAgent).not.toHaveBeenCalled();
  });

  it('sends the approved conflict message when the agent changes before the write', async () => {
    const saved = await saveAgent();
    const deps = makeDeps({
      updateAgent: async (search, updateData, options) => {
        await mongoose.models.Agent.deleteOne({ id: saved.id });
        return methods.updateAgent(search, updateData, options).then(toUpdatableAgent);
      },
    });
    const { res } = await runPanel(
      saved.id,
      { name: 'Renamed' },
      {
        updateAgent: (_req, authorized, input) => updateAgent(authorized, input, makeContext(deps)),
      },
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Agent changed during update; reload and try again',
    });
  });

  it('keeps thrown diagnostics out of the response', async () => {
    const saved = await saveAgent();
    const secret = 'mongodb://admin:hunter2@db.internal/agents { $where: "tenant" }';
    const thrown = Object.assign(new Error(`write failed: ${secret}`), {
      statusCode: 409,
      details: { query: secret },
    });
    const { res } = await runPanel(
      saved.id,
      { name: 'Renamed' },
      {
        updateAgent: jest.fn().mockRejectedValue(thrown),
      },
    );

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Failed to update agent' });
    expect(JSON.stringify((res.json as jest.Mock).mock.calls)).not.toContain('hunter2');
  });

  it('allows toggling an attached action tool off and back on via PATCH while blocking detached action reactivation', async () => {
    const encodedDomain = legacyActionDomainEncode('api.example.com');
    const attachedTool = `ping${actionDelimiter}${encodedDomain}`;
    const detachedDomain = legacyActionDomainEncode('secret.example.com');
    const detachedTool = `secretOp${actionDelimiter}${detachedDomain}`;
    const saved = await saveAgent({
      actions: [`${encodedDomain}${actionDelimiter}act-attached`],
      tools: [attachedTool],
    });
    const deps = makeDeps();

    // Toggle attached action tool off
    const offAuth = await authorize(saved.id);
    const offResult = await updateAgent(offAuth, { tools: [] }, makeContext(deps));
    expect(offResult.ok).toBe(true);
    if (!offResult.ok) return;
    expect(offResult.value.tools).toEqual([]);

    // Toggle attached action tool back on via PATCH -> allowed because domain is still attached
    const onAuth = await authorize(saved.id);
    const onResult = await updateAgent(onAuth, { tools: [attachedTool] }, makeContext(deps));
    expect(onResult.ok).toBe(true);
    if (!onResult.ok) return;
    expect(onResult.value.tools).toEqual([attachedTool]);

    // Attempt to add a tool for an unattached/detached domain via PATCH -> stripped so legacy
    // tool-matching fallback cannot reactivate a detached action
    const detachedAuth = await authorize(saved.id);
    const detachedResult = await updateAgent(
      detachedAuth,
      { tools: [attachedTool, detachedTool] },
      makeContext(deps),
    );
    expect(detachedResult.ok).toBe(true);
    if (!detachedResult.ok) return;
    expect(detachedResult.value.tools).toEqual([attachedTool]);

    const loaded = await loadAgentActionSets(
      {
        id: saved.id,
        actions: detachedResult.value.actions,
        tools: detachedResult.value.tools,
      },
      async (query) =>
        [
          { action_id: 'act-attached', metadata: { domain: 'api.example.com' } },
          { action_id: 'act-detached', metadata: { domain: 'secret.example.com' } },
        ].filter((a) => !query.actionId || query.actionId.includes(a.action_id)),
    );
    expect(loaded).toEqual([
      { action_id: 'act-attached', metadata: { domain: 'api.example.com' } },
    ]);
  });
});

/** Compile-time guard: the update contract exposes no Mongoose `Document` members. */
type UpdateContractHasDocumentMembers = 'save' extends keyof UpdatableAgent | keyof UpdatedAgent
  ? true
  : false;
const updateContractHasDocumentMembers: UpdateContractHasDocumentMembers = false;

describe('toUpdatableAgent', () => {
  it('keeps the JSON body of a stored agent, version history included', async () => {
    const saved = await saveAgent({ instructions: 'Keep the order' });
    await methods.updateAgent({ id: saved.id }, { name: 'Second' }, { updatingUserId: ownerId });
    const stored = await methods.getAgent({ id: saved.id }, {});
    if (!stored) {
      throw new Error('expected the stored agent');
    }

    const record = toUpdatableAgent(stored);

    expect(updateContractHasDocumentMembers).toBe(false);
    expect(record?._id).toBe(stored._id.toString());
    expect(record?.author).toBe(ownerId);
    expect(record?.versions).toHaveLength(2);
    expect(JSON.stringify(record)).toBe(JSON.stringify(stored));
    expect(toUpdatableAgent(null)).toBeNull();
  });
});

describe('legacy OCR migration on updateAgent', () => {
  it('respects an explicit empty or changed tools list when migrating stored OCR resources', async () => {
    const saved = await saveAgent({
      tools: [EToolResources.ocr, EToolResources.execute_code],
      tool_resources: {
        [EToolResources.ocr]: { file_ids: ['ocr-file-1'] },
      },
    });
    const deps = makeDeps();

    const cleared = await updateAgent(await authorize(saved.id), { tools: [] }, makeContext(deps));
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.value.tools).toEqual([]);
      expect(cleared.value.tool_resources?.[EToolResources.ocr]).toBeUndefined();
      expect(cleared.value.tool_resources?.[EToolResources.context]?.file_ids).toEqual([
        'ocr-file-1',
      ]);
    }

    const savedSecond = await saveAgent({
      tools: [EToolResources.ocr, EToolResources.execute_code],
      tool_resources: {
        [EToolResources.ocr]: { file_ids: ['ocr-file-2'] },
      },
    });
    const replaced = await updateAgent(
      await authorize(savedSecond.id),
      { tools: ['web_search'] },
      makeContext(deps),
    );
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.value.tools).toEqual(['web_search']);
    }
  });
});
