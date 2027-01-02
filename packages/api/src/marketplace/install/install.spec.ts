import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  PermissionBits,
  Permissions,
  ResourceType,
  PermissionTypes,
  ListingErrorCodes,
} from 'librechat-data-provider';
import {
  logger,
  createModels,
  createMethods,
  runAsSystem,
  tenantStorage,
  SystemCapabilities,
} from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { MarketplaceRequest } from '../http';
import type { ServerRequest } from '~/types';
import {
  createInstallRepair,
  createAgentInstaller,
  createSkillInstaller,
  createPromptInstaller,
  createCopyTakedownSteps,
  createInstallerRegistry,
  createMCPServerInstaller,
} from './index';
import { createAgent as createAgentService, toCreatedAgent } from '~/agents/creates';
import { createInstructionsPromptAccess } from '~/agents/instructions/access';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { generateCapabilityCheck } from '~/middleware/capabilities';
import { createNativePromptAdapter } from '~/prompts/native';
import { createPromptService } from '~/prompts/service';
import { createListingJobRunner } from '../moderation';
import { resolveSkillCatalog } from '~/agents/skills';
import { createDistributedLock } from '~/cache/lock';
import { createMarketplaceRouter } from '../router';
import { checkAccess } from '~/middleware/access';
import { createKindRegistry } from '../kinds';
import { installLockKey } from './service';
import { loadAgent } from '~/agents/load';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const VIEWER = new Types.ObjectId();
const AUTHOR = new Types.ObjectId();
const TENANT = 'tenant-a';

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let role = 'MARKET';
let tenant = TENANT;
let ownsCopy = true;
let filters: Record<string, unknown> | undefined;
let policy: Record<string, unknown> | undefined;
const grants: string[] = [];
let failRemoteGrant = false;
const invalidated: string[] = [];
const lock = createDistributedLock();

const grantPermission = async (params: { resourceId: string; resourceType: string }) => {
  if (failRemoteGrant && params.resourceType === ResourceType.REMOTE_AGENT) {
    throw new Error('Remote grant interrupted');
  }
  grants.push(`${params.resourceType}:${params.resourceId}`);
};

/** The skill file path with the storage layer replaced by a file row, as the real saver writes. */
const saveSkillFile = async (input: {
  skillId: string;
  relativePath: string;
  content: string;
  mimeType: string;
  executable: boolean;
}) =>
  methods.upsertSkillFile({
    skillId: input.skillId,
    relativePath: input.relativePath,
    file_id: new Types.ObjectId().toString(),
    filename: input.relativePath,
    filepath: `/test/${input.relativePath}`,
    source: 'local',
    mimeType: input.mimeType,
    bytes: input.content.length,
    isExecutable: input.executable,
    author: VIEWER,
    tenantId: tenant,
  });

/** The marketplace-owned server of an MCP listing, read from the listing as the real one is. */
const serverFor = async (listingId: string) => {
  const listing = await methods.getListing(listingId);
  const server = listing?.materializedId
    ? await methods.findMCPServerByObjectId(listing.materializedId.toString())
    : null;
  return server ? { id: server._id.toString(), serverName: server.serverName } : null;
};

/** Whether the user still has to connect to a marketplace MCP server. */
let pendingMCPAuth = false;

const listingMCP = {
  serverFor,
  current: serverFor,
  grant: async (serverId: string, _serverName: string, userId: string) => {
    grants.push(`mcp:${serverId}:${userId}`);
  },
  revoke: async () => undefined,
  needsAuth: async () => pendingMCPAuth,
};

/**
 * The binding of `api/server/services/Agents/instructionsPrompt.js`, built from the same
 * factories over the memory database.
 */
const instructionsPromptAccess = () => {
  const { hasCapability } = generateCapabilityCheck({
    getUserPrincipals: methods.getUserPrincipals,
    hasCapabilityForPrincipals: methods.hasCapabilityForPrincipals,
  });
  return createInstructionsPromptAccess({
    getResourcePermissionsMap: async ({ userId, role, resourceType, resourceIds }) =>
      methods.getEffectivePermissionsForResources(
        await methods.getUserPrincipals({ userId, role }),
        resourceType,
        resourceIds,
      ),
    canManagePrompts: (accessUser) => hasCapability(accessUser, SystemCapabilities.MANAGE_PROMPTS),
    promptService: createPromptService({
      db: methods,
      grantPermission,
      getAppConfig: jest.fn(),
    } as unknown as Parameters<typeof createPromptService>[0]),
    assertAgentInstructionsContent: ({ instructions, filters }) =>
      assertModelBoundContent({ filters, agents: [{ instructions }] }),
    canUsePrompts: (accessUser) =>
      checkAccess({
        user: accessUser as IUser,
        permissionType: PermissionTypes.PROMPTS,
        permissions: [Permissions.USE],
        getRoleByName: methods.getRoleByName,
      }),
    logger,
  });
};

/** The user may attach everything but tools named `forbidden`; MCP tools resolve to their server. */
const toolFilterDeps = () => ({
  getCachedTools: async () => ({}),
  resolveConfigServers: async () => undefined,
  filterAuthorizedTools: async ({
    tools,
    resolvedServerNames,
    hiddenSavedTools,
  }: {
    tools: string[];
    hiddenSavedTools?: ReadonlySet<string>;
    resolvedServerNames?: Set<string>;
  }) => {
    const allowed = tools.filter(
      (tool) =>
        !tool.startsWith('forbidden') &&
        (!filteredTools.includes(tool) || hiddenSavedTools?.has(tool)),
    );
    for (const tool of allowed) {
      if (tool.includes('_mcp_')) {
        resolvedServerNames?.add(tool.split('_mcp_').pop() as string);
      }
    }
    return allowed;
  },
});

/**
 * The production binding of the shared creation service (`createAgentForRequest`) over the
 * memory database. File pruning, agent-reference classification, the subagent check and the
 * tool authorization are stand-ins: their implementations live in
 * `api/server/controllers/agents/v1.js`, which a `packages/api` test cannot import, and the
 * installed payloads carry no edges, subagents or tool resources.
 */
const createAgent = (
  req: ServerRequest,
  input: Record<string, unknown>,
  fixed: Record<string, unknown>,
) =>
  createAgentService(input, {
    user: req.user as never,
    config: req.config,
    request: req as never,
    fixed,
    deps: {
      createAgent: (agentData) => methods.createAgent(agentData).then(toCreatedAgent),
      getFiles: (filter, sort, select) =>
        methods.getFiles(
          filter,
          sort as Parameters<typeof methods.getFiles>[1],
          select as Parameters<typeof methods.getFiles>[2],
        ),
      pruneToolResourceFileIds: async () => 0,
      replaceSubagentGraphAgentId: (subagents) => subagents,
      classifyAgentReferences: async () => ({ missing: [], unauthorized: [] }),
      checkSubagentReferences: async () => null,
      checkPlugins: async () => null,
      instructionsPromptAccess: instructionsPromptAccess(),
      ...toolFilterDeps(),
      grantPermission: (grant) => grantPermission(grant),
    },
  });

const installers = (save: typeof saveSkillFile = saveSkillFile) =>
  createInstallerRegistry([
    createMCPServerInstaller({
      listingMCP,
      checkPermission: async ({ resourceId, userId }) =>
        grants.includes(`mcp:${resourceId}:${userId}`),
    }),
    createAgentInstaller({
      ...methods,
      listingMCP,
      grantPermission,
      invalidateUserDoc: async (userId) => {
        invalidated.push(userId);
      },
      createAgent,
      toolFilterDeps,
      domainParser: async (domain) => domain.replace(/\./g, '---'),
      getDeploymentSkillIds: () => [],
      getFiles: async () => [],
    }),
    createPromptInstaller({ ...methods, grantPermission }),
    createSkillInstaller({
      ...methods,
      grantPermission,
      saveSkillFile: save,
      removeSkillFile: async (_req, file) =>
        methods.deleteSkillFile(file.skillId as string, file.relativePath, file.file_id),
      invalidateUserDoc: async (userId) => {
        invalidated.push(userId);
      },
      deleteSkill: (id) => mongoose.models.Skill.deleteOne({ _id: id }),
      getDeploymentSkillIds: () => [],
    }),
  ]);

let nameAttempts = 50;
let filteredTools: string[] = [];

function app(registry = installers(), kinds?: string[]) {
  const api = express();
  api.use(express.json());
  api.use((req: Request, _res: Response, next: NextFunction) => {
    const marketplace = req as MarketplaceRequest;
    marketplace.user = { id: VIEWER.toString(), role, tenantId: tenant };
    marketplace.config = {
      config: { marketplace: { enabled: true, kinds, skills: { maxNameAttempts: nameAttempts } } },
      filters,
      filteredTools,
      actions: policy,
    } as never;
    tenantStorage.run({ tenantId: tenant }, next);
  });
  api.use(
    '/api/marketplace',
    createMarketplaceRouter({
      updatePermissions: async () => ({ errors: [] }),
      getAppConfig: async () => undefined,
      isBanned: async () => false,
      ...methods,
      getUserPrincipals: async () => [],
      hasCapability: async () => false,
      db: methods,
      kinds: createKindRegistry([]),
      installers: registry,
      lock,
      checkPermission: async () => ownsCopy,
      grantPermission: async () => undefined,
      limiter: { limiterCache: () => undefined, removePorts: () => undefined },
    }),
  );
  return api;
}

const post = (path: string, body: object = {}) =>
  request(app()).post(`/api/marketplace${path}`).send(body);

async function seedListing(
  kind: 'prompt' | 'skill' | 'mcpServer' | 'agent',
  slug: string,
  payload: Record<string, unknown>,
  extra: {
    listing?: Record<string, unknown>;
    files?: Array<Record<string, unknown>>;
    requires?: Array<{ listingId: string; minVersion: number }>;
  } = {},
) {
  const listing = await mongoose.models.Listing.create({
    kind,
    slug,
    ownerId: AUTHOR,
    state: 'published',
    visibility: 'tenant',
    card: { name: slug, summary: '', category: '', tags: [] },
    publishedAt: new Date(),
    tenantId: TENANT,
    ...extra.listing,
  });
  const version = await mongoose.models.ListingVersion.create({
    listingId: listing._id,
    version: 1,
    kind,
    card: { name: slug, summary: '', category: '', tags: [] },
    payload,
    files: extra.files,
    requires: extra.requires,
    payloadHash: 'h',
    review: { state: 'approved', selfApproved: false },
    scan: { blocked: false, warnings: [], scannerVersion: 1 },
    tenantId: TENANT,
  });
  await mongoose.models.Listing.updateOne(
    { _id: listing._id },
    { latestVersionId: version._id, latestVersion: 1 },
  );
  return listing._id.toString();
}

async function nextVersion(
  listingId: string,
  payload: Record<string, unknown>,
  kind: 'skill' | 'prompt' | 'mcpServer' | 'agent' = 'prompt',
) {
  const version = await mongoose.models.ListingVersion.create({
    listingId,
    version: 2,
    kind,
    card: { name: 'n', summary: '', category: '', tags: [] },
    payload,
    files: [],
    payloadHash: 'h2',
    review: { state: 'approved', selfApproved: false },
    scan: { blocked: false, warnings: [], scannerVersion: 1 },
    tenantId: TENANT,
  });
  await mongoose.models.Listing.updateOne(
    { _id: listingId },
    { latestVersionId: version._id, latestVersion: 2 },
  );
  return version;
}

const promptPayload = {
  name: 'Summarize',
  category: 'writing',
  prompt: 'Summarize {{text}}',
  type: 'text',
};
const skillPayload = {
  name: 'reviewer',
  description: 'Reviews code',
  body: 'Be careful.',
  allowedTools: [],
  alwaysApply: true,
  disableModelInvocation: false,
  files: [{ path: 'references/guide.md', executable: true }],
};

async function seedSkill(slug = 'reviewer-skill') {
  /** Skills share one blob, so a test seeding several stores it once. */
  await mongoose.models.ListingBlob.updateOne(
    { sha256: 'abc', tenantId: TENANT },
    { $setOnInsert: { bytes: 5, content: 'guide' } },
    { upsert: true },
  );
  return seedListing('skill', slug, skillPayload, {
    files: [{ path: 'references/guide.md', size: 5, sha256: 'abc', storageKey: 'listingblob:abc' }],
  });
}

const count = (model: string, filter: object = {}) => mongoose.models[model].countDocuments(filter);
/** The request repair builds for a user whose resolved config keeps the marketplace on. */
const enabledRequest = async (): Promise<never> =>
  ({ config: { config: { marketplace: { enabled: true } } } }) as never;
/** The stored count, as it reads before the repair sweep settles marked recounts. */
const storedInstalls = async (listingId: string) =>
  (await mongoose.models.Listing.findById(listingId).lean<{ stats: { installs: number } }>())?.stats
    .installs;
/** The count once the repair sweep has settled every recount owed. */
const installsOf = async (listingId: string) => {
  await runAsSystem(() => methods.recountDirtyInstalls(1_000));
  return storedInstalls(listingId);
};

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  /**
   * Every index is built before the first test: a unique index still building lets duplicate
   * fixtures through, and the builds slow the first requests enough to fail them on a busy disk.
   */
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  methods = createMethods(mongoose);
  await methods.seedDefaultRoles();
  const use = { [Permissions.USE]: true, [Permissions.CREATE]: true };
  for (const name of ['MARKET', 'MARKET_B', 'NO_SKILLS', 'NO_SERVERS']) {
    await mongoose.models.Role.create({
      name,
      tenantId: name === 'MARKET_B' ? 'tenant-b' : TENANT,
      permissions: {
        [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true },
        [PermissionTypes.PROMPTS]: use,
        [PermissionTypes.SKILLS]: { ...use, [Permissions.CREATE]: name !== 'NO_SKILLS' },
        [PermissionTypes.AGENTS]: use,
        [PermissionTypes.MCP_SERVERS]: { ...use, [Permissions.CREATE]: name !== 'NO_SERVERS' },
      },
    });
  }
  await mongoose.models.Role.create({
    name: 'READER',
    tenantId: TENANT,
    permissions: { [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true } },
  });
  await mongoose.models.User.create({
    _id: VIEWER,
    name: 'Viewer',
    email: 'viewer@example.com',
    tenantId: TENANT,
  });
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => {
  filteredTools = [];
  ownsCopy = true;
  role = 'MARKET';
  tenant = TENANT;
  filters = undefined;
  policy = undefined;
  failRemoteGrant = false;
  grants.length = 0;
  invalidated.length = 0;
});

afterEach(async () => {
  for (const model of [
    'Listing',
    'ListingVersion',
    'ListingBlob',
    'ListingJob',
    'Install',
    'PromptGroup',
    'Prompt',
    'Skill',
    'SkillFile',
    'Agent',
    'Action',
    'MCPServer',
  ]) {
    await mongoose.models[model].deleteMany({});
  }
  await mongoose.models.User.updateOne({ _id: VIEWER }, { $unset: { skillStates: '' } });
  nameAttempts = 50;
});

/** An agent listing payload whose one MCP dependency is the given listing. */
const agentPayload = (mcpListing: string) => ({
  name: 'Helper',
  provider: 'openAI',
  model: 'gpt-4o',
  tools: ['search_mcp_docs', 'calculator'],
  mcpServers: [{ name: 'docs', listingId: mcpListing, minVersion: 1 }],
  skills: [],
  actions: [],
});

describe('marketplace install', () => {
  it('installs a prompt once however many times the same key is retried', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);

    const [first, second] = await Promise.all([
      post(`/listings/${id}/install`, { idempotencyKey: 'key-1' }),
      post(`/listings/${id}/install`, { idempotencyKey: 'key-1' }),
    ]);
    const third = await post(`/listings/${id}/install`, { idempotencyKey: 'key-1' });

    /** A request that finds the other one still holding the lock, with no row yet, is told to retry. */
    expect([first.status, second.status]).toContain(200);
    expect([first.status, second.status].every((status) => status === 200 || status === 409)).toBe(
      true,
    );
    expect(third.status).toBe(200);
    expect(third.body).toMatchObject({ installed: true, state: 'active', version: 1 });
    expect(await count('PromptGroup')).toBe(1);
    expect(await count('Prompt')).toBe(1);
    const group = await mongoose.models.PromptGroup.findOne().lean<{
      _id: Types.ObjectId;
      productionId: Types.ObjectId;
      marketplace: { listingId: Types.ObjectId };
    }>();
    expect(group?._id.toString()).toBe(third.body.targetId);
    expect(group?.productionId).toBeTruthy();
    expect(group?.marketplace.listingId.toString()).toBe(id);
    expect(await installsOf(id)).toBe(1);

    const list = await request(app()).get('/api/marketplace/listings');
    expect(list.body.items[0].installed).toBe(true);
  });

  it('installs a skill inactive with alwaysApply off, and suffixes a name collision', async () => {
    const id = await seedSkill();
    await mongoose.models.Skill.create({
      name: 'reviewer',
      description: 'Mine',
      author: VIEWER,
      authorName: 'Viewer',
      tenantId: TENANT,
    });

    const res = await post(`/listings/${id}/install`, { idempotencyKey: 'key-2' });

    expect(res.body.state).toBe('active');
    const copy = await mongoose.models.Skill.findById(res.body.targetId).lean<{
      name: string;
      alwaysApply: boolean;
      source: string;
      sourceMetadata: { listingId: string };
    }>();
    expect(copy).toMatchObject({ name: 'reviewer-2', alwaysApply: false, source: 'marketplace' });
    expect(copy?.sourceMetadata.listingId).toBe(id);
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates: Record<string, boolean>;
    }>();
    expect(user?.skillStates[res.body.targetId]).toBe(false);
    expect(await count('SkillFile', { skillId: res.body.targetId, isExecutable: true })).toBe(1);
    expect(grants).toContain(`${ResourceType.SKILL}:${res.body.targetId}`);
    expect(invalidated).toContain(VIEWER.toString());
  });

  it('fails a skill install instead of growing the skill-state map past its limit', async () => {
    const id = await seedSkill();
    const ids = Array.from({ length: 200 }, () => new Types.ObjectId());
    const full = Object.fromEntries(ids.map((key) => [key.toString(), true]));
    await mongoose.models.Skill.collection.insertMany(
      ids.map((_id, index) => ({ _id, name: `held-${index}`, tenantId: TENANT })),
    );
    await mongoose.models.User.updateOne({ _id: VIEWER }, { $set: { skillStates: full } });

    const res = await post(`/listings/${id}/install`, { idempotencyKey: 'k-full' }).expect(200);

    expect(res.body).toMatchObject({ installed: false, state: 'failed' });
    expect(res.body.error.code).toBe('LISTING_LIMIT_REACHED');
    expect(await count('Skill')).toBe(200);
  });

  it('does not hold a dependency skill that failed to install for the agent', async () => {
    const skill = await seedSkill();
    const ids = Array.from({ length: 200 }, () => new Types.ObjectId());
    await mongoose.models.Skill.collection.insertMany(
      ids.map((_id, index) => ({ _id, name: `held-${index}`, tenantId: TENANT })),
    );
    await mongoose.models.User.updateOne(
      { _id: VIEWER },
      { $set: { skillStates: Object.fromEntries(ids.map((key) => [key.toString(), true])) } },
    );
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );

    await post(`/listings/${id}/install`, { idempotencyKey: 'k-unavailable' }).expect(200);

    const row = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      state: string;
      activatedBy?: string[];
    }>();
    expect(row?.state).toBe('failed');
    expect(row?.activatedBy ?? []).toHaveLength(0);
  });

  it('does not claim a dependency skill rebuilt onto another copy while the agent installs', async () => {
    const skill = await seedSkill();
    await post(`/listings/${skill}/install`, { idempotencyKey: 'k-skill' }).expect(200);
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    await mongoose.models.Install.updateOne({ listingId: skill }, { $set: { activatedBy: [] } });
    const claim = methods.claimSkillActivation;
    const spy = jest.spyOn(methods, 'claimSkillActivation').mockImplementation(async (params) => {
      await mongoose.models.Install.updateOne(
        { listingId: skill },
        { $set: { targetId: new Types.ObjectId() } },
      );
      return claim(params);
    });

    await post(`/listings/${id}/install`, { idempotencyKey: 'k-moved' }).expect(200);
    spy.mockRestore();

    const row = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      activatedBy?: string[];
    }>();
    expect(row?.activatedBy ?? []).toHaveLength(0);
  });

  it('describes what each dependency may do and that its skill is turned on, from version metadata only', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );

    const status = await request(app()).get(`/api/marketplace/listings/${id}/install`).expect(200);

    expect(status.body.requirements).toEqual([
      expect.objectContaining({
        listingId: skill,
        state: 'installable',
        activates: true,
        capabilities: expect.any(Array),
      }),
    ]);
    const viewer = { userId: VIEWER.toString(), principals: async () => [] };
    const found = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.getInstallableListing(skill, viewer, { metadata: true }),
    );
    expect(found.ok && found.value.version).toMatchObject({ version: 1 });
    expect(found.ok && found.value.version.payload).toBeUndefined();
    expect(found.ok && found.value.version.files).toBeUndefined();

    /** An installed dependency names its installed version, so an install sends it as reviewed. */
    const own = await post(`/listings/${skill}/install`, { idempotencyKey: 'k-own-skill' });
    await mongoose.models.ListingVersion.updateOne(
      { listingId: skill, version: 1 },
      { capabilities: ['executableFiles'] },
    );
    await nextVersion(skill, {}, 'skill');
    const after = await request(app()).get(`/api/marketplace/listings/${id}/install`).expect(200);
    const row = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      versionId: Types.ObjectId;
    }>();
    expect(own.status).toBe(200);
    expect(after.body.requirements).toEqual([
      expect.objectContaining({
        state: 'installed',
        versionId: row!.versionId.toString(),
        capabilities: ['executableFiles'],
      }),
    ]);
    await mongoose.models.Listing.updateOne({ _id: skill }, { state: 'unlisted' });
    const hidden = await request(app()).get(`/api/marketplace/listings/${id}/install`).expect(200);
    expect(hidden.body.requirements[0]).toMatchObject({
      state: 'installed',
      kind: 'skill',
      capabilities: ['executableFiles'],
    });
    expect(hidden.body.requirements[0].activates).toBeUndefined();
    expect(hidden.body.requirements[0].name).toBeUndefined();
  });

  it('marks a skill dependency as activating only when an install will switch it on', async () => {
    const skill = await seedSkill('dep-skill');
    const ownSkill = await seedSkill('own-skill');
    const prompt = await seedListing('prompt', 'dep-prompt', promptPayload);
    const mcp = await seedListing('mcpServer', 'dep-mcp', {
      title: 'Docs',
      type: 'streamable-http',
      url: 'https://docs.example.com/mcp',
    });
    const makeAgent = (slug: string, skillId: string, extras: string[] = []) =>
      seedListing(
        'agent',
        slug,
        {
          ...agentPayload(new Types.ObjectId().toString()),
          tools: ['calculator'],
          mcpServers: [],
          skills: [{ listingId: skillId, minVersion: 1 }],
        },
        {
          requires: [skillId, ...extras].map((listingId) => ({ listingId, minVersion: 1 })),
        },
      );
    const agent = await makeAgent('coach-one', skill, [prompt, mcp]);
    const second = await makeAgent('coach-two', skill);
    const ownAgent = await makeAgent('coach-own', ownSkill);
    const reqFor = async (listingId: string, depId: string) => {
      const res = await request(app())
        .get(`/api/marketplace/listings/${listingId}/install`)
        .expect(200);
      return res.body.requirements.find((item: { listingId: string }) => item.listingId === depId);
    };

    // Not installed: skill installs and turns on; prompt and MCP never set activates.
    const before = await request(app())
      .get(`/api/marketplace/listings/${agent}/install`)
      .expect(200);
    expect(before.body.requirements).toEqual([
      expect.objectContaining({ listingId: skill, state: 'installable', activates: true }),
      expect.not.objectContaining({ activates: true }),
      expect.not.objectContaining({ activates: true }),
    ]);

    // Missing skill-create permission makes it unavailable without activates.
    role = 'NO_SKILLS';
    expect(await reqFor(agent, skill)).toMatchObject({ state: 'unavailable', forbidden: true });
    expect((await reqFor(agent, skill)).activates).toBeUndefined();
    role = 'MARKET';

    // Installing the agent turns the skill on: neither the installed agent nor a second agent says "Will be turned on".
    await post(`/listings/${agent}/install`, { idempotencyKey: 'k-agent-on' }).expect(200);
    const installedSkill = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      targetId: Types.ObjectId;
    }>();
    expect(await reqFor(agent, skill)).toMatchObject({ state: 'installed' });
    expect((await reqFor(agent, skill)).activates).toBeUndefined();
    expect((await reqFor(second, skill)).activates).toBeUndefined();

    // Turning alwaysApply on while active keeps activates unset.
    await mongoose.models.Skill.updateOne({ _id: installedSkill!.targetId }, { alwaysApply: true });
    expect((await reqFor(agent, skill)).activates).toBeUndefined();

    // User switches the skill off while the first agent stays installed: the already-installed agent still omits activates.
    await mongoose.models.User.updateOne(
      { _id: VIEWER },
      { $set: { [`skillStates.${installedSkill!.targetId}`]: false } },
    );
    expect((await reqFor(agent, skill)).activates).toBeUndefined();

    // Uninstalling the agent leaves the dependency-owned skill off: installing an agent will turn it back on.
    await request(app())
      .delete(`/api/marketplace/listings/${agent}/install`)
      .send({ deleteCopy: true })
      .expect(200);
    expect(await reqFor(agent, skill)).toMatchObject({ state: 'installed', activates: true });

    // A skill installed directly by the user keeps its own state, whether off or turned on (default-active override cleared).
    const own = await post(`/listings/${ownSkill}/install`, { idempotencyKey: 'k-own-off' }).expect(
      200,
    );
    expect(await reqFor(ownAgent, ownSkill)).toMatchObject({ state: 'installed' });
    expect((await reqFor(ownAgent, ownSkill)).activates).toBeUndefined();
    await mongoose.models.User.updateOne(
      { _id: VIEWER },
      { $unset: { [`skillStates.${own.body.targetId}`]: '' } },
    );
    expect((await reqFor(ownAgent, ownSkill)).activates).toBeUndefined();
  });

  it('retries skill override cleanup after the copy disappears', async () => {
    const id = await seedSkill();
    const res = await post(`/listings/${id}/install`, { idempotencyKey: 'retry-cleanup' }).expect(
      200,
    );
    const target = res.body.targetId;
    const spy = jest
      .spyOn(methods, 'unsetSkillState')
      .mockRejectedValueOnce(new Error('interrupted'));
    const remove = () =>
      request(app()).delete(`/api/marketplace/listings/${id}/install`).send({ deleteCopy: true });
    await remove();
    spy.mockRestore();
    await remove().expect(200);
    expect(await count('User', { _id: VIEWER, [`skillStates.${target}`]: { $exists: true } })).toBe(
      0,
    );
  });

  it('does not count overrides of deleted skills toward the skill-state limit', async () => {
    const id = await seedSkill();
    const orphans = Object.fromEntries(
      Array.from({ length: 200 }, () => [new Types.ObjectId().toString(), true]),
    );
    await mongoose.models.User.updateOne({ _id: VIEWER }, { $set: { skillStates: orphans } });

    const res = await post(`/listings/${id}/install`, { idempotencyKey: 'k-orphans' }).expect(200);

    expect(res.body).toMatchObject({ installed: true, state: 'active' });
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates: Record<string, boolean>;
    }>();
    expect(Object.keys(user?.skillStates ?? {})).toEqual([res.body.targetId]);
  });

  it('refuses a removed listing, another tenant and a role without the kind permission', async () => {
    const open = await seedListing('prompt', 'open-one', promptPayload);
    const removed = await seedListing('prompt', 'gone-one', promptPayload, {
      listing: { state: 'removed' },
    });

    expect((await post(`/listings/${removed}/install`, { idempotencyKey: 'k' })).status).toBe(404);

    role = 'MARKET_B';
    tenant = 'tenant-b';
    const other = await post(`/listings/${open}/install`, { idempotencyKey: 'k' });
    expect(other.status).toBe(404);
    expect(other.body).toEqual({ code: 'LISTING_NOT_FOUND' });

    role = 'READER';
    tenant = TENANT;
    const denied = await post(`/listings/${open}/install`, { idempotencyKey: 'k' });
    expect(denied.status).toBe(403);
    /** Not the code of a listing they may not reach: the page says which right is missing. */
    expect(denied.body).toEqual({ code: 'LISTING_KIND_FORBIDDEN' });
    expect(await count('PromptGroup')).toBe(0);
  });

  it('does not leave a usable copy when the listing is taken down while it is made', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const prompt = installers().get('prompt')!;
    const registry = createInstallerRegistry([
      {
        ...prompt,
        create: async (context) => {
          await mongoose.models.Listing.updateOne({ _id: id }, { state: 'removed' });
          return prompt.create(context);
        },
      },
    ]);
    const api = express();
    api.use(express.json());
    api.use((req: Request, _res: Response, next: NextFunction) => {
      const marketplace = req as MarketplaceRequest;
      marketplace.user = { id: VIEWER.toString(), role, tenantId: tenant };
      marketplace.config = { config: { marketplace: { enabled: true } } };
      tenantStorage.run({ tenantId: tenant }, next);
    });
    api.use(
      '/api/marketplace',
      createMarketplaceRouter({
        updatePermissions: async () => ({ errors: [] }),
        getAppConfig: async () => undefined,
        isBanned: async () => false,
        ...methods,
        getUserPrincipals: async () => [],
        hasCapability: async () => false,
        db: methods,
        kinds: createKindRegistry([]),
        installers: registry,
        lock,
        checkPermission: async () => ownsCopy,
        grantPermission: async () => undefined,
        limiter: { limiterCache: () => undefined, removePorts: () => undefined },
      }),
    );

    const res = await request(api)
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k' });

    expect(res.body).toMatchObject({ state: 'failed', error: { code: 'LISTING_REMOVED' } });
    expect(await count('PromptGroup')).toBe(0);
    expect(await installsOf(id)).toBe(0);
  });

  /** An install row whose copy an earlier attempt made from `older`, then stopped. */
  async function leftCopy(older: Record<string, unknown>) {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );
    await tenantStorage.run({ tenantId: TENANT }, () =>
      installers()
        .get('prompt')!
        .create({
          req: {} as never,
          user: { id: VIEWER.toString(), name: 'Viewer', tenantId: TENANT },
          targetId: row.targetId.toString(),
          listingId: id,
          version: {
            id: listing!.latestVersionId.toString(),
            version: 0,
            payload: older,
            files: [],
          },
          installDependency: async () => ({ state: 'unavailable' }),
        }),
    );
    await post(`/listings/${id}/install`, { idempotencyKey: 'k' }).expect(200);
    const group = await mongoose.models.PromptGroup.findById(row.targetId).lean<{
      productionId: Types.ObjectId;
    }>();
    return mongoose.models.Prompt.findById(group?.productionId).lean<{
      prompt: string;
      type: string;
    }>();
  }

  it('reconciles a copy an earlier attempt left to the version being installed', async () => {
    const production = await leftCopy({ ...promptPayload, prompt: 'An older draft' });
    expect(production?.prompt).toBe(promptPayload.prompt);
  });

  it('reconciles the prompt type when only the type differs', async () => {
    const production = await leftCopy({ ...promptPayload, type: 'chat' });
    expect(production?.type).toBe('text');
  });

  it('corrects an install count an interrupted settle left behind', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-count' }).expect(200);
    await mongoose.models.Listing.updateOne({ _id: id }, { 'stats.installs': 0 });

    await post(`/listings/${id}/install`, { idempotencyKey: 'k-count' }).expect(200);

    expect(await installsOf(id)).toBe(1);
  });

  it('does not let a recount with a stale read overwrite a newer count', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-race' }).expect(200);
    await mongoose.models.Listing.updateOne({ _id: id }, { 'stats.installs': 0 });
    const original = mongoose.models.Listing.updateOne.bind(mongoose.models.Listing);
    const spy = jest.spyOn(mongoose.models.Listing, 'updateOne');
    spy.mockImplementationOnce(((...args: Parameters<typeof original>) => {
      /** Between the recount's read and its write, the row goes away and another writer moves the count. */
      return (async () => {
        await mongoose.models.Install.deleteMany({});
        await original({ _id: id }, { 'stats.installs': 3 });
        return original(...args);
      })();
    }) as never);

    await tenantStorage.run({ tenantId: TENANT }, () => methods.recountListingInstalls(id));
    spy.mockRestore();

    expect(await installsOf(id)).toBe(0);
  });

  it('keeps a recount owed if the final write landed after its install disappeared', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-final' }).expect(200);
    const original = mongoose.models.Listing.updateOne.bind(mongoose.models.Listing);
    const spy = jest.spyOn(mongoose.models.Listing, 'updateOne');
    spy.mockImplementationOnce(((...args: Parameters<typeof original>) => {
      return (async () => {
        await mongoose.models.Install.deleteMany({});
        return original(...args);
      })();
    }) as never);
    try {
      await expect(
        runAsSystem(() => methods.recountDirtyInstalls(100, undefined, 1)),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(await installsOf(id)).toBe(0);
  });

  it('refuses to install a prompt the content filters block', async () => {
    filters = {
      prompts: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: 'Summarize' }],
          fields: ['text'],
        },
      },
    };
    const id = await seedListing('prompt', 'summarize', promptPayload);

    const res = await post(`/listings/${id}/install`, { idempotencyKey: 'k-filter' }).expect(200);

    expect(res.body).toMatchObject({
      installed: false,
      state: 'failed',
      error: { code: 'LISTING_CONTENT_BLOCKED' },
    });
    expect(await count('PromptGroup')).toBe(0);
  });

  it('does not decorate a listing with an install that is still pending', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k-pending',
      }),
    );

    const list = await request(app()).get('/api/marketplace/listings');

    expect(list.body.items[0].installed).toBe(false);
  });

  it('moves a pending install to the version a retry installs, before settling it', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const first = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: first!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k-retry',
      }),
    );
    const newer = await nextVersion(id, { ...promptPayload, prompt: 'Newer {{text}}' });
    const leaky = createPromptInstaller({ ...methods, grantPermission });
    const registry = createInstallerRegistry([
      { ...leaky, create: (context) => leaky.create({ ...context, held: () => false }) },
    ]);

    await request(app(registry))
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k-retry' });

    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{
      state: string;
      versionId: Types.ObjectId;
    }>();
    expect(row?.state).toBe('pending');
    expect(row?.versionId.toString()).toBe(newer._id.toString());
  });

  it('retries an interrupted initial owner grant without replacing the pending copy', async () => {
    const id = await seedListing('prompt', 'retry', promptPayload);
    ownsCopy = false;
    const registry = createInstallerRegistry([
      createPromptInstaller({
        ...methods,
        grantPermission: async () => {
          throw new Error('grant unavailable');
        },
      }),
    ]);
    const install = () =>
      request(app(registry))
        .post(`/api/marketplace/listings/${id}/install`)
        .send({ idempotencyKey: 'retry-grant' });
    await install();
    const group = await mongoose.models.PromptGroup.findOne({}).lean<{ _id: Types.ObjectId }>();
    const retried = await post(`/listings/${id}/install`, { idempotencyKey: 'retry-grant' }).expect(
      200,
    );
    expect(retried.body).toMatchObject({ state: 'active', targetId: group!._id.toString() });
    expect(grants).toContain(`${ResourceType.PROMPTGROUP}:${group!._id.toString()}`);
  });

  it('retries a failed install onto a fresh target', async () => {
    filters = {
      prompts: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: 'Summarize' }],
          fields: ['text'],
        },
      },
    };
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const failed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-a' }).expect(200);
    expect(failed.body.state).toBe('failed');
    filters = undefined;

    const retried = await post(`/listings/${id}/install`, { idempotencyKey: 'k-b' }).expect(200);

    expect(retried.body).toMatchObject({ installed: true, state: 'active' });
    expect(retried.body.targetId).not.toBe(failed.body.targetId);
    expect(await count('Install')).toBe(1);
  });

  it('reports a deleted copy as not installed', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-gone' }).expect(200);
    await mongoose.models.PromptGroup.deleteMany({});

    const res = await request(app()).get(`/api/marketplace/listings/${id}/install`).expect(200);

    expect(res.body).toMatchObject({ installed: false, state: 'active' });
  });

  it('rebuilds a deleted copy under a new copy id, since a soft-deleted skill keeps the old one', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const first = await post(`/listings/${id}/install`, { idempotencyKey: 'k-new' }).expect(200);
    await mongoose.models.PromptGroup.deleteMany({});

    const again = await post(`/listings/${id}/install`, { idempotencyKey: 'k-new' }).expect(200);

    expect(again.body).toMatchObject({ installed: true, state: 'active' });
    expect(again.body.targetId).not.toBe(first.body.targetId);
    expect(await count('Install')).toBe(1);
  });

  it('keeps a prompt reinstalled during cleanup of the deleted copy', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const install = () =>
      post(`/listings/${id}/install`, { idempotencyKey: 'k-rebuild' }).expect(200);
    const first = await install();
    const remove = mongoose.models.Install.deleteMany.bind(mongoose.models.Install);
    const spy = jest.spyOn(mongoose.models.Install, 'deleteMany').mockImplementationOnce(((
      ...args: Parameters<typeof remove>
    ) =>
      (async () => {
        const rebuilt = await install();
        expect(rebuilt.body.targetId).not.toBe(first.body.targetId);
        return remove(...args);
      })()) as never);
    try {
      await tenantStorage.run({ tenantId: TENANT }, () =>
        methods.deletePromptGroup({ _id: first.body.targetId }),
      );
    } finally {
      spy.mockRestore();
    }
    const status = await request(app()).get(`/api/marketplace/listings/${id}/install`).expect(200);
    expect(status.body.installed).toBe(true);
    expect(status.body.targetId).not.toBe(first.body.targetId);
  });

  it('recounts a delayed install after a sweep has already counted the old state', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const mark = methods.markInstallsDirty;
    const spy = jest
      .spyOn(methods, 'markInstallsDirty')
      .mockImplementationOnce(async (listingId) => {
        await mark(listingId);
        await runAsSystem(() => methods.recountDirtyInstalls(100));
      });
    try {
      await post(`/listings/${id}/install`, { idempotencyKey: 'k-slow' }).expect(200);
    } finally {
      spy.mockRestore();
    }
    expect(await installsOf(id)).toBe(1);
  });

  it('settles the install count in the repair sweep, including a recount a stopped request left owed', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-count' }).expect(200);
    expect(await storedInstalls(id)).toBe(0);
    /** A sweep leaves a marker younger than its cutoff: the transition that set it may still be landing. */
    await runAsSystem(() => methods.recountDirtyInstalls(100, new Date(Date.now() - 60_000)));
    expect(await storedInstalls(id)).toBe(0);
    expect(await installsOf(id)).toBe(1);

    await request(app()).delete(`/api/marketplace/listings/${id}/install`).send({}).expect(200);
    expect(await storedInstalls(id)).toBe(1);
    expect(await installsOf(id)).toBe(0);

    /** A request that marked the count and stopped before its row write still converges. */
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-stopped' }).expect(200);
    await installsOf(id);
    await tenantStorage.run({ tenantId: TENANT }, () => methods.markInstallsDirty(id));
    await mongoose.models.Install.deleteMany({ listingId: id });
    expect(await installsOf(id)).toBe(0);
  });

  it('treats the upper and lower case spellings of a listing id as one install', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);

    const results = await Promise.all([
      post(`/listings/${id}/install`, { idempotencyKey: 'k-case' }),
      post(`/listings/${id.toUpperCase()}/install`, { idempotencyKey: 'k-case' }),
    ]);

    /** One spelling installs; the other is the same install, answered or told to retry while it runs. */
    expect(results.map((res) => res.status)).toContain(200);
    expect(results.every((res) => res.status === 200 || res.status === 409)).toBe(true);
    expect(await count('PromptGroup')).toBe(1);
    expect(await installsOf(id)).toBe(1);
  });

  it('refuses to install a skill whose text or files the content filters block', async () => {
    const id = await seedSkill();
    const pii = (field: string, regex: string) => ({
      skills: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex }],
          fields: [field],
        },
      },
    });

    filters = pii('instructions', 'careful');
    const body = await post(`/listings/${id}/install`, { idempotencyKey: 'k-body' }).expect(200);
    filters = pii('file_text', 'guide');
    const file = await post(`/listings/${id}/install`, { idempotencyKey: 'k-file' }).expect(200);

    for (const res of [body, file]) {
      expect(res.body).toMatchObject({
        installed: false,
        state: 'failed',
        error: { code: 'LISTING_CONTENT_BLOCKED' },
      });
    }
    expect(await count('Skill')).toBe(0);
    expect(await count('SkillFile')).toBe(0);
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(Object.keys(user?.skillStates ?? {})).toHaveLength(0);
  });

  it('reconciles a skill copy an earlier attempt left: body, metadata and file set', async () => {
    const id = await seedSkill();
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.SKILL,
        idempotencyKey: 'k',
      }),
    );
    await tenantStorage.run({ tenantId: TENANT }, () =>
      installers()
        .get('skill')!
        .create({
          req: {} as never,
          user: { id: VIEWER.toString(), name: 'Viewer', tenantId: TENANT },
          targetId: row.targetId.toString(),
          listingId: id,
          version: {
            id: listing!.latestVersionId.toString(),
            version: 0,
            payload: {
              ...skillPayload,
              body: 'An older draft.',
              description: 'Old',
              files: [{ path: 'old.md', executable: false }],
            },
            files: [{ path: 'old.md', sha256: 'abc' }],
          },
          installDependency: async () => ({ state: 'unavailable' }),
        }),
    );

    await post(`/listings/${id}/install`, { idempotencyKey: 'k' }).expect(200);

    const copy = await mongoose.models.Skill.findById(row.targetId).lean<{
      body: string;
      description: string;
    }>();
    expect(copy).toMatchObject({ body: skillPayload.body, description: skillPayload.description });
    const paths = await mongoose.models.SkillFile.find({ skillId: row.targetId }).lean<
      Array<{ relativePath: string }>
    >();
    expect(paths.map((file) => file.relativePath)).toEqual(['references/guide.md']);
  });

  it("removes a user's installs on erasure and takes them off the listing count", async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'key-erase' });
    expect(await installsOf(id)).toBe(1);

    const removed = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.deleteUserInstalls(VIEWER),
    );

    expect(removed).toBe(1);
    expect(await count('Install')).toBe(0);
    expect(await installsOf(id)).toBe(0);
  });

  it('recounts on a retried erasure when the first one stops before deleting the rows', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'key-erase-retry' });
    await installsOf(id);
    const spy = jest
      .spyOn(mongoose.models.Listing, 'updateMany')
      .mockRejectedValueOnce(new Error('recount failed'));

    await expect(
      tenantStorage.run({ tenantId: TENANT }, () => methods.deleteUserInstalls(VIEWER)),
    ).rejects.toThrow('recount failed');
    spy.mockRestore();
    await tenantStorage.run({ tenantId: TENANT }, () => methods.deleteUserInstalls(VIEWER));

    expect(await count('Install')).toBe(0);
    expect(await installsOf(id)).toBe(0);
  });

  it('names the missing kind right on update and copy deletion, and still uninstalls', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'key-right' }).expect(200);
    role = 'READER';
    const remove = (deleteCopy: boolean) =>
      request(app()).delete(`/api/marketplace/listings/${id}/install`).send({ deleteCopy });

    for (const res of [await post(`/listings/${id}/install/update`), await remove(true)]) {
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ code: 'LISTING_KIND_FORBIDDEN' });
    }

    const kept = await remove(false);
    expect(kept.body).toEqual({ ok: true, copy: 'kept' });
    expect(await count('PromptGroup')).toBe(1);
  });

  it('uninstalls, decrementing installs, and deletes the copy on request', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'key-3' });
    expect(await installsOf(id)).toBe(1);
    const before = (await mongoose.models.Listing.findById(id).lean<{ updatedAt: Date }>())
      ?.updatedAt;

    const res = await request(app())
      .delete(`/api/marketplace/listings/${id}/install`)
      .send({ deleteCopy: true });

    expect(res.status).toBe(200);
    expect(await installsOf(id)).toBe(0);
    expect(await count('Install')).toBe(0);
    expect(await count('PromptGroup')).toBe(0);
    expect(await count('Listing', { _id: id })).toBe(1);
    const after = (await mongoose.models.Listing.findById(id).lean<{ updatedAt: Date }>())
      ?.updatedAt;
    expect(after && before && after >= before).toBe(true);
  });

  it('refuses an install or update of a version the user did not review and changes nothing', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const first = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const reviewed = first?.latestVersionId.toString();
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-rev', versionId: reviewed }).expect(
      200,
    );
    const newer = await nextVersion(id, { ...promptPayload, prompt: 'Newer {{text}}' });

    const update = await post(`/listings/${id}/install/update`, { versionId: reviewed });
    expect(update.status).toBe(409);
    expect(update.body).toEqual({ code: 'INSTALL_VERSION_CHANGED' });
    expect(await count('Prompt')).toBe(1);

    await post(`/listings/${id}/install/update`, { versionId: newer._id.toString() }).expect(200);
    expect(await count('Prompt')).toBe(2);
  });

  it('keeps the copy on uninstall and refuses an update once the user can no longer write to it', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'key-lost' }).expect(200);
    await nextVersion(id, { ...promptPayload, prompt: 'Newer {{text}}' });
    ownsCopy = false;

    const update = await post(`/listings/${id}/install/update`);
    const res = await request(app())
      .delete(`/api/marketplace/listings/${id}/install`)
      .send({ deleteCopy: true });

    expect(update.status).toBe(403);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, copy: 'kept' });
    expect(await count('Install')).toBe(0);
    expect(await count('PromptGroup')).toBe(1);
  });

  it('does not let an uninstall from a stale view remove the copy a reinstall made', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const first = await post(`/listings/${id}/install`, { idempotencyKey: 'k-tab-1' }).expect(200);
    await request(app())
      .delete(`/api/marketplace/listings/${id}/install`)
      .send({ deleteCopy: true, targetId: first.body.targetId })
      .expect(200);
    const second = await post(`/listings/${id}/install`, { idempotencyKey: 'k-tab-2' }).expect(200);

    /** The first tab still shows the copy it installed, and asks again. */
    const stale = await request(app())
      .delete(`/api/marketplace/listings/${id}/install`)
      .send({ deleteCopy: true, targetId: first.body.targetId });

    expect(stale.status).toBe(409);
    expect(await mongoose.models.PromptGroup.exists({ _id: second.body.targetId })).not.toBeNull();
    expect(await count('Install')).toBe(1);
  });

  it('does not roll an install back to a version older than the one it holds', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-old' }).expect(200);
    const stale = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.getInstallableListing(id, { userId: VIEWER.toString(), principals: async () => [] }),
    );
    const newer = await nextVersion(id, { ...promptPayload, prompt: 'Newer {{text}}' });
    await mongoose.models.Install.updateOne({}, { versionId: newer._id });
    const spy = jest.spyOn(methods, 'getInstallableListing').mockResolvedValue(stale);

    const res = await post(`/listings/${id}/install/update`);
    spy.mockRestore();

    expect(res.status).toBe(200);
    const row = await mongoose.models.Install.findOne().lean<{ versionId: Types.ObjectId }>();
    expect(row?.versionId.toString()).toBe(newer._id.toString());
  });

  it('does not rebuild a deleted copy at a version older than the one the install holds', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-stale' }).expect(200);
    const stale = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.getInstallableListing(id, { userId: VIEWER.toString(), principals: async () => [] }),
    );
    const newer = await nextVersion(id, { ...promptPayload, prompt: 'Newer {{text}}' });
    await mongoose.models.Install.updateOne({}, { versionId: newer._id });
    await mongoose.models.PromptGroup.deleteMany({});
    const spy = jest.spyOn(methods, 'getInstallableListing').mockResolvedValueOnce(stale);

    await post(`/listings/${id}/install`, { idempotencyKey: 'k-stale' }).expect(200);
    spy.mockRestore();

    const row = await mongoose.models.Install.findOne().lean<{ versionId: Types.ObjectId }>();
    expect(row?.versionId.toString()).toBe(newer._id.toString());
  });

  it('removes the unfinished copy of a pending install on uninstall, and browse does not list it as installed', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-pend' }).expect(200);
    await mongoose.models.Install.updateOne({}, { state: 'pending' });

    const list = await request(app()).get('/api/marketplace/listings');
    expect(list.body.items[0].installed).toBeFalsy();

    await request(app()).delete(`/api/marketplace/listings/${id}/install`).send({}).expect(200);
    expect(await count('Install')).toBe(0);
    expect(await count('PromptGroup')).toBe(0);
  });

  it('applies an update: a skill keeps alwaysApply off, a prompt gets a new production version', async () => {
    const skillId = await seedSkill();
    const promptId = await seedListing('prompt', 'summarize', promptPayload);
    const skill = await post(`/listings/${skillId}/install`, { idempotencyKey: 'k-s' });
    const prompt = await post(`/listings/${promptId}/install`, { idempotencyKey: 'k-p' });
    const next = async (listingId: string, kind: string, payload: Record<string, unknown>) => {
      const version = await mongoose.models.ListingVersion.create({
        listingId,
        version: 2,
        kind,
        card: { name: 'n', summary: '', category: '', tags: [] },
        payload,
        files: [],
        payloadHash: 'h2',
        review: { state: 'approved', selfApproved: false },
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
        tenantId: TENANT,
      });
      await mongoose.models.Listing.updateOne(
        { _id: listingId },
        { latestVersionId: version._id, latestVersion: 2 },
      );
    };
    await next(skillId, 'skill', { ...skillPayload, body: 'Be very careful.', alwaysApply: true });
    await next(promptId, 'prompt', { ...promptPayload, prompt: 'Summarize in one line: {{text}}' });

    const state = await request(app()).get(`/api/marketplace/listings/${skillId}/install`);
    expect(state.body).toMatchObject({ version: 1, latestVersion: 2, updateAvailable: true });
    await post(`/listings/${skillId}/install/update`).expect(200);
    await post(`/listings/${promptId}/install/update`).expect(200);

    const copy = await mongoose.models.Skill.findById(skill.body.targetId).lean<{
      body: string;
      alwaysApply: boolean;
    }>();
    expect(copy).toMatchObject({ body: 'Be very careful.', alwaysApply: false });
    /** The new version bundles no files, so the one the first version had is removed. */
    expect(await count('SkillFile', { skillId: skill.body.targetId })).toBe(0);
    const group = await mongoose.models.PromptGroup.findById(prompt.body.targetId).lean<{
      productionId: Types.ObjectId;
    }>();
    const production = await mongoose.models.Prompt.findById(group?.productionId).lean<{
      prompt: string;
    }>();
    expect(production?.prompt).toBe('Summarize in one line: {{text}}');
    expect(await count('Prompt')).toBe(2);
    const after = await request(app()).get(`/api/marketplace/listings/${skillId}/install`);
    expect(after.body).toMatchObject({ version: 2, updateAvailable: false });
  });

  it('resumes a prompt update interrupted between promotion and the group rename', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rename' });
    await nextVersion(id, { ...promptPayload, name: 'Renamed', prompt: 'New text' });
    const registry = createInstallerRegistry([
      createPromptInstaller({
        ...methods,
        grantPermission,
        updatePromptGroup: async () => {
          throw new Error('interrupted');
        },
      }),
    ]);
    const url = `/api/marketplace/listings/${id}/install`;
    await request(app(registry)).post(`${url}/update`).expect(500);
    const status = await request(app()).get(url);
    expect(status.body).toMatchObject({ version: 1, updateIncomplete: true });

    await request(app()).post(`${url}/update`).expect(200);
    const group = await mongoose.models.PromptGroup.findById(installed.body.targetId);
    expect(group?.name).toBe('Renamed');
    expect(await count('Prompt')).toBe(2);
  });

  it('does not record a new version when the listing is taken down while it is applied', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-u' });
    const version = await nextVersion(id, {
      ...promptPayload,
      name: 'Renamed',
      prompt: 'Summarize in one line: {{text}}',
    });
    const prompt = installers().get('prompt')!;
    const registry = createInstallerRegistry([
      {
        ...prompt,
        update: async (context) => {
          await mongoose.models.Listing.updateOne({ _id: id }, { state: 'removed' });
          return prompt.update(context);
        },
      },
    ]);

    const res = await request(app(registry)).post(`/api/marketplace/listings/${id}/install/update`);

    expect(res.body).toEqual({ code: 'LISTING_REMOVED' });
    const row = await mongoose.models.Install.findOne().lean<{ versionId: Types.ObjectId }>();
    expect(row?.versionId.toString()).not.toBe(version._id.toString());
    const group = await mongoose.models.PromptGroup.findById(installed.body.targetId).lean<{
      name: string;
    }>();
    expect(group?.name).toBe('Renamed');
  });

  it('does not carry a stored usage count to the copy', async () => {
    const id = await seedListing('prompt', 'summarize', {
      ...promptPayload,
      numberOfGenerations: 5,
    });
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-n' });
    const generations = async () =>
      (
        await mongoose.models.PromptGroup.findById(installed.body.targetId).lean<{
          numberOfGenerations?: number;
        }>()
      )?.numberOfGenerations ?? 0;
    expect(await generations()).toBe(0);

    await nextVersion(id, { ...promptPayload, numberOfGenerations: 9 });
    await post(`/listings/${id}/install/update`).expect(200);

    expect(await generations()).toBe(0);
  });

  it('rebuilds a deleted copy as a pending install, so a stop part way is repaired whole', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-r' }).expect(200);
    await mongoose.models.PromptGroup.deleteMany({});
    const prompt = installers().get('prompt')!;
    const stopped = createInstallerRegistry([
      {
        ...prompt,
        create: async (context) => {
          await prompt.create(context);
          throw new Error('stopped before the grant finished');
        },
      },
    ]);

    await request(app(stopped))
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k-r' });

    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{ state: string }>();
    expect(row?.state).toBe('pending');
    expect(await installsOf(id)).toBe(0);
  });

  it('records the version a rebuild installs, so an interrupted rebuild is repaired at it', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-rv' }).expect(200);
    const newer = await nextVersion(id, { ...promptPayload, prompt: 'Newer {{text}}' });
    await mongoose.models.PromptGroup.deleteMany({});
    const prompt = installers().get('prompt')!;
    const stopped = createInstallerRegistry([
      {
        ...prompt,
        create: async (context) => {
          await prompt.create(context);
          throw new Error('stopped before the grant finished');
        },
      },
    ]);

    await request(app(stopped))
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k-rv' });

    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{
      state: string;
      versionId: Types.ObjectId;
    }>();
    expect(row?.state).toBe('pending');
    expect(row?.versionId.toString()).toBe(newer._id.toString());
  });

  it('claims dependency skills for the new copy when a deleted agent is rebuilt', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-ra' }).expect(200);
    await mongoose.models.Agent.deleteMany({});

    const rebuilt = await post(`/listings/${id}/install`, { idempotencyKey: 'k-ra' }).expect(200);

    const row = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      activatedBy?: string[];
    }>();
    expect(row?.activatedBy).toContain(rebuilt.body.targetId);
  });

  it('stops an install at the next write once its lease is lost, leaving the row pending', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    let lost = false;
    const leaky = createPromptInstaller({
      ...methods,
      grantPermission,
      createPromptGroup: async (data) => {
        const created = await methods.createPromptGroup(data);
        lost = true;
        return created;
      },
    });
    const registry = createInstallerRegistry([
      { ...leaky, create: (context) => leaky.create({ ...context, held: () => !lost }) },
    ]);

    await request(app(registry))
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k-lease' });

    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{ state: string }>();
    expect(row?.state).toBe('pending');
    expect(await count('PromptGroup')).toBe(1);
    expect(grants).toHaveLength(0);
  });

  it('does not rebuild over a row a successor worker already moved to its own copy', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-s' }).expect(200);
    const successor = new Types.ObjectId();
    const prompt = installers().get('prompt')!;
    const stale = createInstallerRegistry([
      {
        ...prompt,
        exists: async () => {
          await mongoose.models.Install.updateOne({ listingId: id }, { targetId: successor });
          return false;
        },
      },
    ]);

    await request(app(stale)).post(`/api/marketplace/listings/${id}/install`).send({
      idempotencyKey: 'k-s',
    });

    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{
      state: string;
      targetId: Types.ObjectId;
    }>();
    expect(row?.state).toBe('active');
    expect(row?.targetId.toString()).toBe(successor.toString());
  });

  it('restarts the repair budget when a deleted copy is rebuilt', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-b' }).expect(200);
    await mongoose.models.Install.updateOne({ listingId: id }, { $set: { attempts: 5 } });
    await mongoose.models.PromptGroup.deleteMany({});
    const prompt = installers().get('prompt')!;
    const stopped = createInstallerRegistry([
      {
        ...prompt,
        create: async () => {
          throw new Error('stopped');
        },
      },
    ]);

    await request(app(stopped))
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k-b' });

    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{
      state: string;
      attempts: number;
    }>();
    expect(row).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('removes the copy a failed rebuild made under the new copy id', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-f' }).expect(200);
    await mongoose.models.PromptGroup.deleteMany({});
    const prompt = installers().get('prompt')!;
    const failing = createInstallerRegistry([
      {
        ...prompt,
        create: async (context) => {
          await prompt.create(context);
          return { ok: false, code: 'INVALID' };
        },
      },
    ]);

    const res = await request(app(failing))
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k-f' });

    expect(res.body).toMatchObject({ state: 'failed' });
    expect(await count('PromptGroup')).toBe(0);
  });

  it('applies the new name when it updates', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-m' });
    await nextVersion(id, { ...promptPayload, name: 'Renamed', category: 'code', command: 'sum' });

    await post(`/listings/${id}/install/update`).expect(200);

    const group = await mongoose.models.PromptGroup.findById(installed.body.targetId).lean<{
      name: string;
      category: string;
      command: string;
    }>();
    expect(group).toMatchObject({ name: 'Renamed', category: 'code', command: 'sum' });
  });

  it('applies a renamed skill name when it updates', async () => {
    const id = await seedSkill();
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-n' });
    const version = await nextVersion(id, { ...skillPayload, name: 'auditor' });
    await mongoose.models.ListingVersion.updateOne({ _id: version._id }, { kind: 'skill' });

    await post(`/listings/${id}/install/update`).expect(200);

    const copy = await mongoose.models.Skill.findById(installed.body.targetId).lean<{
      name: string;
    }>();
    expect(copy?.name).toBe('auditor');
  });

  it('leaves the copy and its files alone when an update finds no free name', async () => {
    const id = await seedSkill();
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-c' });
    const version = await nextVersion(id, { ...skillPayload, name: 'auditor', files: [] });
    await mongoose.models.ListingVersion.updateOne(
      { _id: version._id },
      { kind: 'skill', files: [] },
    );
    await mongoose.models.Skill.create({
      name: 'auditor',
      description: 'Mine',
      author: VIEWER,
      authorName: 'Viewer',
      tenantId: TENANT,
    });
    nameAttempts = 1;

    await post(`/listings/${id}/install/update`);

    const copy = await mongoose.models.Skill.findById(installed.body.targetId).lean<{
      name: string;
    }>();
    expect(copy?.name).toBe('reviewer');
    expect(await count('SkillFile', { skillId: installed.body.targetId })).toBe(1);
  });

  it('reports a skill update that stopped after one file as incomplete, and the repair sweep finishes it', async () => {
    const id = await seedSkill();
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-r' });
    const skillId = installed.body.targetId;
    await tenantStorage.run({ tenantId: TENANT }, () =>
      saveSkillFile({
        skillId,
        relativePath: 'mine.md',
        content: 'mine',
        mimeType: 'text/plain',
        executable: false,
      }),
    );
    for (const sha256 of ['def', 'ghi']) {
      await mongoose.models.ListingBlob.updateOne(
        { sha256, tenantId: TENANT },
        { $setOnInsert: { bytes: 3, content: sha256 } },
        { upsert: true },
      );
    }
    const version = await nextVersion(id, {
      ...skillPayload,
      body: 'Be very careful.',
      files: [
        { path: 'references/guide.md', executable: false },
        { path: 'references/extra.md', executable: false },
      ],
    });
    await mongoose.models.ListingVersion.updateOne(
      { _id: version._id },
      {
        kind: 'skill',
        files: [
          { path: 'references/guide.md', size: 3, sha256: 'def', storageKey: 'listingblob:def' },
          { path: 'references/extra.md', size: 3, sha256: 'ghi', storageKey: 'listingblob:ghi' },
        ],
      },
    );
    let saved = 0;
    const dying = installers(async (input) => {
      saved += 1;
      if (saved > 1) {
        throw new Error('stopped');
      }
      return saveSkillFile(input);
    });

    await request(app(dying)).post(`/api/marketplace/listings/${id}/install/update`).send({});

    const paths = async () =>
      (await mongoose.models.SkillFile.find({ skillId }).lean<Array<{ relativePath: string }>>())
        .map((file) => file.relativePath)
        .sort();
    expect(await paths()).toEqual(['mine.md', 'references/guide.md']);
    expect((await mongoose.models.Skill.findById(skillId).lean<{ body: string }>())?.body).toBe(
      'Be careful.',
    );
    const half = await request(app()).get(`/api/marketplace/listings/${id}/install`);
    expect(half.body).toMatchObject({ version: 1, updateIncomplete: true, updateAvailable: true });

    const repairAs = async (
      editable: boolean,
      marketplace: Record<string, unknown> = { enabled: true },
    ) => {
      await runAsSystem(() =>
        mongoose.models.Install.updateOne(
          { listingId: id },
          { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
          { timestamps: false },
        ),
      );
      await createInstallRepair({
        db: methods,
        installers: installers(),
        lock,
        checkPermission: async () => editable,
        getRoleByName: methods.getRoleByName,
        buildRequest: async () =>
          ({
            user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
            config: { config: { marketplace } },
          }) as never,
        isBanned: async () => false,
        canInstall: async () => true,
      }).runOnce();
    };
    /** A copy the user can no longer edit, or a kind switched off since, is not touched by the resume. */
    await repairAs(false);
    expect(await paths()).toEqual(['mine.md', 'references/guide.md']);
    await repairAs(true, { enabled: true, kinds: ['prompt'] });
    expect(await paths()).toEqual(['mine.md', 'references/guide.md']);

    await repairAs(true);

    expect(await paths()).toEqual(['references/extra.md', 'references/guide.md']);
    expect((await mongoose.models.Skill.findById(skillId).lean<{ body: string }>())?.body).toBe(
      'Be very careful.',
    );
    const done = await request(app()).get(`/api/marketplace/listings/${id}/install`);
    expect(done.body).toMatchObject({ version: 2, updateAvailable: false });
    expect(done.body.updateIncomplete).toBeUndefined();
  });
});

describe('marketplace install takedown and repair', () => {
  it('a security takedown disables the copy, and a disabled skill is not offered to a turn', async () => {
    const skillListing = await seedSkill();
    const promptListing = await seedListing('prompt', 'summarize', promptPayload);
    const skill = await post(`/listings/${skillListing}/install`, { idempotencyKey: 'k-s' });
    const prompt = await post(`/listings/${promptListing}/install`, { idempotencyKey: 'k-p' });
    const catalog = async () => {
      const result = await tenantStorage.run({ tenantId: TENANT }, () =>
        resolveSkillCatalog({
          accessibleSkillIds: [new Types.ObjectId(skill.body.targetId)],
          listSkillsByAccess: methods.listSkillsByAccess,
          userId: VIEWER.toString(),
          skillStates: { [skill.body.targetId]: true },
        }),
      );
      return result.listedSkills.length;
    };
    expect(await catalog()).toBe(1);

    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.takedownListing({ listingId: skillListing, reason: 'unsafe', disableCopies: true }),
    );
    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.takedownListing({ listingId: promptListing, reason: 'unsafe', disableCopies: false }),
    );
    const runner = createListingJobRunner({
      db: methods,
      lock,
      steps: createCopyTakedownSteps(methods),
    });
    await runner.runOnce();

    expect(await catalog()).toBe(0);
    const install = await mongoose.models.Install.findOne({ listingId: skillListing }).lean<{
      state: string;
    }>();
    expect(install?.state).toBe('disabled');
    const kept = await mongoose.models.PromptGroup.findById(prompt.body.targetId).lean<{
      marketplace: { disabled: boolean };
    }>();
    expect(kept?.marketplace.disabled).toBe(false);
    const disabled = await mongoose.models.Skill.findById(skill.body.targetId).lean<{
      marketplace: { disabled: boolean };
    }>();
    const store = { getPrompt: jest.fn(), getPromptIds: jest.fn() };
    const resolved = await createNativePromptAdapter(store).resolvePrompt({
      group: {
        _id: 'g',
        name: 'n',
        author: 'a',
        authorName: 'a',
        source: 'native',
        marketplace: { disabled: true },
      },
      selection: { type: 'production' },
    });
    expect(disabled?.marketplace.disabled).toBe(true);
    expect(resolved.ok).toBe(false);
  });

  it('a disabled prompt copy is hidden from the prompt library reads', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-lib' });
    const groupId: string = installed.body.targetId;
    const service = createPromptService({
      db: methods,
      grantPermission: async () => undefined,
      getAppConfig: jest.fn(),
    } as unknown as Parameters<typeof createPromptService>[0]);
    const listed = () =>
      tenantStorage.run({ tenantId: TENANT }, () =>
        methods.getListPromptGroupsByAccess({ accessibleIds: [groupId] }),
      );
    expect((await service.getPrompts({ groupId })).length).toBe(1);
    expect((await listed()).data).toHaveLength(1);

    await mongoose.models.PromptGroup.updateOne({ _id: groupId }, { 'marketplace.disabled': true });

    expect(await service.getPrompts({ groupId })).toEqual([]);
    expect(await service.getPromptGroup({ groupId })).toBeNull();
    expect((await listed()).data).toHaveLength(0);
  });

  it('a security takedown also disables a copy kept after its install was removed', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k' });
    await request(app()).delete(`/api/marketplace/listings/${id}/install`).send({}).expect(200);
    expect(await count('Install')).toBe(0);

    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.takedownListing({ listingId: id, reason: 'unsafe', disableCopies: true }),
    );
    const cleared: string[] = [];
    await createListingJobRunner({
      db: methods,
      lock,
      steps: createCopyTakedownSteps(methods, undefined, async (groupId) => {
        cleared.push(groupId);
      }),
    }).runOnce();

    const copy = await mongoose.models.PromptGroup.findById(installed.body.targetId).lean<{
      marketplace: { disabled: boolean };
    }>();
    expect(copy?.marketplace.disabled).toBe(true);
    expect(cleared).toEqual([installed.body.targetId]);
  });

  it('a takedown leaves a pending install to the repair sweep, which cleans its copy before failing it', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );

    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.takedownListing({ listingId: id, reason: 'unsafe', disableCopies: true }),
    );
    await createListingJobRunner({
      db: methods,
      lock,
      steps: createCopyTakedownSteps(methods),
    }).runOnce();

    const settled = await mongoose.models.Install.findById(row._id).lean<{ state: string }>();
    expect(settled?.state).toBe('pending');
    await runAsSystem(() => methods.recountListingInstalls(id));
    expect(await installsOf(id)).toBe(0);
  });

  it('the repair sweep finishes a pending install whose copy already exists', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    let permission = 'none';
    const registry = createInstallerRegistry([
      createPromptInstaller({
        ...methods,
        grantPermission: async () => {
          permission = 'owner';
        },
      }),
    ]);
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );
    /** The crash window: the copy was made, the row never moved on. */
    await tenantStorage.run({ tenantId: TENANT }, () =>
      registry.get('prompt')!.create({
        recordGrant: async () => {
          await methods.recordInstallGrant(row._id, row.targetId, row.versionId);
        },
        req: {} as never,
        installDependency: async () => ({ state: 'unavailable' }),
        user: { id: VIEWER.toString(), name: 'Viewer', tenantId: TENANT },
        targetId: row.targetId.toString(),
        listingId: id,
        version: {
          id: listing!.latestVersionId.toString(),
          version: 1,
          payload: promptPayload,
          files: [],
        },
      }),
    );
    expect(permission).toBe('owner');
    permission = 'viewer';
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { _id: row._id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );

    const repair = createInstallRepair({
      db: methods,
      installers: registry,
      lock,
      checkPermission: async ({ requiredPermission }) => requiredPermission === PermissionBits.VIEW,
      getRoleByName: methods.getRoleByName,
      buildRequest: async () =>
        ({
          user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
          config: { config: { marketplace: { enabled: true } } },
        }) as never,
      isBanned: async () => false,
      canInstall: async () => true,
    });
    expect(await repair.runOnce()).toBe(1);

    const settled = await mongoose.models.Install.findById(row._id).lean<{ state: string }>();
    expect(permission).toBe('viewer');
    expect(settled?.state).toBe('active');
    expect(await count('PromptGroup')).toBe(1);
    expect(await installsOf(id)).toBe(1);
  });

  it('the repair sweep leaves the attempt count alone for an install another request holds', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { _id: row._id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );
    const held = await lock.acquire(
      installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, id),
      60_000,
    );

    const repair = createInstallRepair({
      db: methods,
      installers: installers(),
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: async () =>
        ({
          user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
          config: { config: { marketplace: { enabled: true } } },
        }) as never,
      isBanned: async () => false,
      canInstall: async () => true,
    });
    await repair.runOnce();
    await lock.release(installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, id), held!);

    const after = await mongoose.models.Install.findById(row._id).lean<{ attempts: number }>();
    expect(after?.attempts).toBe(1);
  });

  it('the repair sweep fails the row and removes the copy of a removed listing', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const registry = installers();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );
    await tenantStorage.run({ tenantId: TENANT }, () =>
      registry.get('prompt')!.create({
        req: {} as never,
        user: { id: VIEWER.toString(), name: 'Viewer', tenantId: TENANT },
        targetId: row.targetId.toString(),
        listingId: id,
        version: {
          id: listing!.latestVersionId.toString(),
          version: 1,
          payload: promptPayload,
          files: [],
        },
        installDependency: async () => ({ state: 'unavailable' }),
      }),
    );
    await mongoose.models.Listing.updateOne({ _id: id }, { state: 'removed' });
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { _id: row._id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );

    await createInstallRepair({
      db: methods,
      installers: registry,
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: enabledRequest,
      isBanned: async () => false,
      canInstall: async () => true,
    }).runOnce();

    const failed = await mongoose.models.Install.findById(row._id).lean<{ state: string }>();
    expect(failed?.state).toBe('failed');
    expect(await count('PromptGroup')).toBe(0);
  });

  it('the repair sweep makes no copy for a user who can no longer install', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { _id: row._id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );

    const repair = createInstallRepair({
      db: methods,
      installers: installers(),
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: async () =>
        ({
          user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
          config: { config: { marketplace: { enabled: true } } },
        }) as never,
      isBanned: async () => false,
      canInstall: async () => false,
    });
    await repair.runOnce();

    const after = await mongoose.models.Install.findById(row._id).lean<{
      state: string;
      error?: { code: string };
    }>();
    /* The role still holds the kind, so what was lost is marketplace access. */
    expect(after).toMatchObject({ state: 'failed', error: { code: 'LISTING_FORBIDDEN' } });
    expect(await count('PromptGroup')).toBe(0);
  });

  describe('the repair sweep applies the gates the install route does', () => {
    const stalePending = async () => {
      const id = await seedListing('prompt', 'summarize', promptPayload);
      const listing = await mongoose.models.Listing.findById(id).lean<{
        latestVersionId: Types.ObjectId;
      }>();
      const row = await tenantStorage.run({ tenantId: TENANT }, () =>
        methods.beginInstall({
          userId: VIEWER,
          listingId: id,
          versionId: listing!.latestVersionId,
          targetType: ResourceType.PROMPTGROUP,
          idempotencyKey: 'k',
        }),
      );
      await runAsSystem(() =>
        mongoose.models.Install.updateOne(
          { _id: row._id },
          { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
          { timestamps: false },
        ),
      );
      return { id, row };
    };
    const sweep = (over: Partial<Parameters<typeof createInstallRepair>[0]>) =>
      createInstallRepair({
        db: methods,
        installers: installers(),
        lock,
        checkPermission: async () => true,
        getRoleByName: methods.getRoleByName,
        buildRequest: enabledRequest,
        canInstall: async () => true,
        isBanned: async () => false,
        ...over,
      }).runOnce();

    it('releases the first skill of a pending agent when the next is refused, then retries cleanly', async () => {
      const first = await seedSkill();
      const second = await seedSkill('another-skill');
      const mcp = await seedMCP();
      const skills = [first, second].map((listingId) => ({ listingId, minVersion: 1 }));
      const id = await seedListing(
        'agent',
        'helper',
        {
          ...agentPayload(mcp),
          tools: [],
          skills,
        },
        { requires: [...skills, { listingId: mcp, minVersion: 1 }] },
      );
      const path = `/listings/${id}/install`;
      const key = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, second);
      const serverKey = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, mcp);
      const held = await lock.acquire(key, 60_000);
      const server = await lock.acquire(serverKey, 60_000);
      try {
        const pending = await post(path, { idempotencyKey: 'first' });
        expect(pending.body.state).toBe('pending');
      } finally {
        await lock.release(key, held!);
        await lock.release(serverKey, server!);
      }
      role = 'NO_SKILLS';
      await sweep({
        staleMs: 0,
        buildRequest: async () =>
          ({
            user: { id: VIEWER.toString(), role, tenantId: TENANT },
            config: { config: { marketplace: { enabled: true } } },
          }) as ServerRequest,
      });
      const status = await request(app()).get(`/api/marketplace${path}`);
      expect(status.body).toMatchObject({
        state: 'failed',
        error: { code: ListingErrorCodes.KIND_FORBIDDEN, kind: 'skill' },
      });
      expect(await count('Agent')).toBe(0);
      expect(await count('Install', { listingId: mcp })).toBe(0);
      expect(
        await count('Install', {
          listingId: first,
          state: 'active',
          'activatedBy.0': { $exists: false },
        }),
      ).toBe(1);
      role = 'MARKET';
      const retry = await post(path, { idempotencyKey: 'retry' });
      expect(retry.body.state).toBe('active');
      expect(await count('Skill')).toBe(2);
    });

    it('keeps a granted copy on exhaustion after delete access was revoked', async () => {
      const id = await seedListing('prompt', 'summary', promptPayload);
      await post(`/listings/${id}/install`, { idempotencyKey: 'granted' }).expect(200);
      await runAsSystem(() =>
        mongoose.models.Install.updateOne(
          { listingId: id },
          { $set: { state: 'pending', attempts: 10, updatedAt: new Date(Date.now() - 3_600_000) } },
          { timestamps: false },
        ),
      );
      await sweep({
        maxAttempts: 1,
        checkPermission: async ({ requiredPermission }) =>
          requiredPermission === PermissionBits.VIEW,
      });
      expect(await count('Install', { state: 'failed' })).toBe(1);
      expect(await count('PromptGroup')).toBe(1);
    });

    it('makes no copy once the listing is unlisted', async () => {
      const { id } = await stalePending();
      await mongoose.models.Listing.updateOne({ _id: id }, { $set: { state: 'unlisted' } });
      await sweep({});
      expect(await count('PromptGroup')).toBe(0);
    });

    it('makes no copy while the user config disables the marketplace', async () => {
      await stalePending();
      await sweep({ buildRequest: async () => ({ config: { config: {} } }) as never });
      expect(await count('PromptGroup')).toBe(0);
    });

    it('makes no copy for a user who is banned', async () => {
      await stalePending();
      await sweep({ isBanned: async () => true });
      expect(await count('PromptGroup')).toBe(0);
    });

    it('fails the install of a user who no longer exists', async () => {
      const { row } = await stalePending();
      await sweep({ buildRequest: async () => null });
      const failed = await mongoose.models.Install.findById(row._id).lean<{
        state: string;
        error?: { code: string };
      }>();
      expect(failed).toMatchObject({ state: 'failed', error: { code: 'LISTING_FORBIDDEN' } });
      expect(await count('PromptGroup')).toBe(0);
    });

    it('names the kind right on the row when the role lost it', async () => {
      const { row } = await stalePending();
      await sweep({
        canInstall: async () => false,
        buildRequest: async () =>
          ({
            user: { id: VIEWER.toString(), role: 'READER', tenantId: TENANT },
            config: { config: { marketplace: { enabled: true } } },
          }) as never,
      });
      const failed = await mongoose.models.Install.findById(row._id).lean<{
        state: string;
        error?: { code: string };
      }>();
      expect(failed).toMatchObject({ state: 'failed', error: { code: 'LISTING_KIND_FORBIDDEN' } });
    });

    it('makes no copy for a user whose account is being deleted', async () => {
      await stalePending();
      await sweep({
        buildRequest: async () =>
          ({
            user: { id: VIEWER.toString(), agentTriggerDeletionStartedAt: new Date() },
            config: { config: { marketplace: { enabled: true } } },
          }) as never,
      });
      expect(await count('PromptGroup')).toBe(0);
    });
  });

  it('the repair sweep releases the skills an abandoned agent install switched on', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-abandon' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    /** The install stopped after switching the skill on, and the listing was then taken down. */
    await mongoose.models.Listing.updateOne({ _id: id }, { state: 'removed' });
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { listingId: id },
        { $set: { state: 'pending', updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );

    await createInstallRepair({
      db: methods,
      installers: installers(),
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: enabledRequest,
      isBanned: async () => false,
      canInstall: async () => true,
    }).runOnce();

    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{ state: string }>();
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(row?.state).toBe('failed');
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(false);
  });

  it('the repair sweep removes the copy of an install that ran out of attempts', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const registry = installers();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );
    await tenantStorage.run({ tenantId: TENANT }, () =>
      registry.get('prompt')!.create({
        req: {} as never,
        user: { id: VIEWER.toString(), name: 'Viewer', tenantId: TENANT },
        targetId: row.targetId.toString(),
        listingId: id,
        version: {
          id: listing!.latestVersionId.toString(),
          version: 1,
          payload: promptPayload,
          files: [],
        },
        installDependency: async () => ({ state: 'unavailable' }),
      }),
    );
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { _id: row._id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000), attempts: 5 } },
        { timestamps: false },
      ),
    );

    const repair = createInstallRepair({
      db: methods,
      installers: registry,
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: async () =>
        ({
          user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
          config: { config: { marketplace: { enabled: true } } },
        }) as never,
      isBanned: async () => false,
      canInstall: async () => true,
    });
    await repair.runOnce();

    const failed = await mongoose.models.Install.findById(row._id).lean<{ state: string }>();
    expect(failed?.state).toBe('failed');
    expect(await count('PromptGroup')).toBe(0);
  });

  it('the repair sweep revokes a shared target even when its grant is already gone', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const listing = await mongoose.models.Listing.findById(id).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const row = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.beginInstall({
        userId: VIEWER,
        listingId: id,
        versionId: listing!.latestVersionId,
        targetType: ResourceType.PROMPTGROUP,
        idempotencyKey: 'k',
      }),
    );
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { _id: row._id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000), attempts: 5 } },
        { timestamps: false },
      ),
    );
    const removed: string[] = [];
    const shared = createInstallerRegistry([
      {
        ...installers().get('prompt')!,
        sharedTarget: true,
        exists: async () => false,
        remove: async ({ targetId }) => {
          removed.push(targetId);
        },
      },
    ]);

    await createInstallRepair({
      db: methods,
      installers: shared,
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: enabledRequest,
      isBanned: async () => false,
      canInstall: async () => true,
    }).runOnce();

    expect(removed.map(String)).toEqual([row.targetId.toString()]);
  });
});

/** An MCP listing whose materialized server is named differently from the author's `docs`. */
async function seedMCP(listing: Record<string, unknown> = {}) {
  const id = await seedListing(
    'mcpServer',
    'docs-server',
    { type: 'streamable-http', url: 'https://8.8.8.8/mcp', title: 'Docs' },
    { listing },
  );
  const materialized = await mongoose.models.MCPServer.create({
    serverName: 'docs-copy',
    normalizedServerName: 'docs-copy',
    config: { type: 'streamable-http', url: 'https://8.8.8.8/mcp', title: 'Docs' },
    author: AUTHOR,
    listingId: id,
    tenantId: TENANT,
  });
  await mongoose.models.Listing.updateOne({ _id: id }, { materializedId: materialized._id });
  return id;
}

describe('marketplace agent install', () => {
  it('repairs a partial agent owner grant on the same copy before settling', async () => {
    const id = await seedListing('agent', 'helper', {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
    });
    const install = () => post(`/listings/${id}/install`, { idempotencyKey: 'partial' });
    failRemoteGrant = true;
    await install();
    const row = await tenantStorage.run({ tenantId: TENANT }, () => methods.getInstall(VIEWER, id));
    expect(row?.state).toBe('pending');
    expect(grants).toContain(`${ResourceType.AGENT}:${row!.targetId}`);
    expect(grants).not.toContain(`${ResourceType.REMOTE_AGENT}:${row!.targetId}`);

    failRemoteGrant = false;
    const retried = await install();
    expect(retried.body).toMatchObject({ state: 'active', targetId: row!.targetId });
    expect(grants).toContain(`${ResourceType.REMOTE_AGENT}:${row!.targetId}`);
  });

  it('keeps an editor downgrade made while a partial agent grant is being retried', async () => {
    const id = await seedListing('agent', 'helper', {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
    });
    const path = `/api/marketplace/listings/${id}/install`;
    const body = { idempotencyKey: 'downgrade' };
    failRemoteGrant = true;
    await request(app()).post(path).send(body);
    failRemoteGrant = false;
    const installer = installers().get('agent')!;
    const registry = createInstallerRegistry([
      {
        ...installer,
        async create(context) {
          await methods.preserveInstallGrants(ResourceType.AGENT, context.targetId, [
            VIEWER.toString(),
          ]);
          grants.splice(0, grants.length, 'editor');
          return installer.create(context);
        },
      },
    ]);
    await request(app(registry)).post(path).send(body);
    expect(grants).toEqual(['editor']);
  });

  it('reviews the running MCP version even when the install and latest approval differ', async () => {
    const mcp = await seedMCP({ materializedVersion: 1 });
    const id = await seedListing('agent', 'helper', agentPayload(mcp), {
      requires: [{ listingId: mcp, minVersion: 1 }],
    });
    await post(`/listings/${mcp}/install`, { idempotencyKey: 'k-shared' }).expect(200);
    const second = await nextVersion(mcp, {}, 'mcpServer');
    await mongoose.models.ListingVersion.updateOne(
      { _id: second._id },
      { capabilities: ['network:docs.example'] },
    );
    const preview = async () => {
      const result = await request(app())
        .get(`/api/marketplace/listings/${id}/install`)
        .expect(200);
      return result.body.requirements[0];
    };
    const previous = await preview();
    expect(previous.capabilities).toEqual([]);
    await mongoose.models.Listing.updateOne({ _id: mcp }, { materializedVersion: 2 });
    expect(await preview()).toMatchObject({
      state: 'installed',
      versionId: second._id.toString(),
      capabilities: ['network:docs.example'],
    });
    const stale = await post(`/listings/${id}/install`, {
      idempotencyKey: 'k-stale',
      dependencies: { [mcp]: previous.versionId },
    });
    expect(stale.body).toMatchObject({ error: { code: ListingErrorCodes.VERSION_CHANGED } });
  });

  it('keeps what the author chose for memories, and clears it with a version without it', async () => {
    const base = { ...agentPayload(''), tools: ['calculator'], mcpServers: [] };
    const id = await seedListing('agent', 'helper', { ...base, memory_access: 'none' });
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-memory' }).expect(200);
    expect(await mongoose.models.Agent.findOne({}).lean()).toMatchObject({ memory_access: 'none' });
    await nextVersion(id, base, 'agent');
    await post(`/listings/${id}/install/update`).expect(200);
    const updated = await mongoose.models.Agent.findOne({}).lean();
    expect(updated).not.toHaveProperty('memory_access');
  });

  it('installs the dependency first and points the copy at the materialized server', async () => {
    const mcp = await seedMCP();
    const id = await seedListing('agent', 'helper', agentPayload(mcp), {
      requires: [{ listingId: mcp, minVersion: 1 }],
    });

    const before = await request(app()).get(`/api/marketplace/listings/${id}/install`);
    expect(before.body.requirements).toEqual([
      expect.objectContaining({ listingId: mcp, state: 'installable', name: 'docs-server' }),
    ]);

    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-agent' });

    expect(installed.body).toMatchObject({ installed: true, state: 'active' });
    const dependency = await mongoose.models.Install.findOne({ listingId: mcp }).lean<{
      state: string;
    }>();
    expect(dependency?.state).toBe('active');
    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      tools: string[];
      mcpServerNames: string[];
      marketplace: { listingId: Types.ObjectId; disabled: boolean };
    }>();
    expect(copy?.tools).toEqual(['search_mcp_docs-copy', 'calculator']);
    expect(copy?.mcpServerNames).toEqual(['docs-copy']);
    expect(copy?.marketplace.listingId.toString()).toBe(id);
    expect(grants.some((grant) => grant.startsWith('mcp:'))).toBe(true);

    const after = await request(app()).get(`/api/marketplace/listings/${id}/install`);
    expect(after.body.requirements).toEqual([expect.objectContaining({ state: 'installed' })]);

    role = 'MARKET_B';
    tenant = 'tenant-b';
    const other = await post(`/listings/${id}/install`, { idempotencyKey: 'k-agent' });
    expect(other.status).toBe(404);
    expect(await count('Agent')).toBe(1);
  });

  it.each([
    ['removed', { state: 'removed' }],
    ['private', { visibility: 'private' }],
    ['disabled', {}],
  ] as const)(
    'leaves a %s server off without reporting a missing right',
    async (reason, listing) => {
      role = 'NO_SERVERS';
      const api = app(installers(), reason === 'disabled' ? ['agent'] : undefined);
      const mcp = await seedMCP(listing);
      const id = await seedListing('agent', 'helper', agentPayload(mcp), {
        requires: [{ listingId: mcp, minVersion: 1 }],
      });

      const path = `/api/marketplace/listings/${id}/install`;
      const status = await request(api).get(path);
      const installed = await request(api).post(path).send({ idempotencyKey: 'k-agent' });

      expect(status.body.requirements).toEqual([
        expect.objectContaining({ state: 'unavailable', forbidden: false }),
      ]);
      expect(installed.body).toMatchObject({ installed: true, state: 'active' });
      const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        tools: string[];
        mcpServerNames: string[];
      }>();
      expect(copy?.tools).toEqual(['calculator']);
      expect(copy?.mcpServerNames).toEqual([]);
      expect(await count('Install', { listingId: mcp })).toBe(0);
    },
  );

  it.each([
    ['NO_SKILLS', 'skill'],
    ['NO_SERVERS', 'mcpServer'],
  ])('refuses the whole install before creating either dependency for %s', async (name, kind) => {
    const mcp = await seedMCP();
    const skill = await seedSkill();
    const skills = [{ listingId: skill, minVersion: 1 }];
    const id = await seedListing(
      'agent',
      'helper',
      { ...agentPayload(mcp), skills },
      {
        requires: [{ listingId: mcp, minVersion: 1 }, ...skills],
      },
    );
    role = name;
    const path = `/listings/${id}/install`;
    const status = await request(app()).get(`/api/marketplace${path}`);
    expect(status.body.requirements).toContainEqual(
      expect.objectContaining({ kind, state: 'unavailable' }),
    );
    const denied = await post(path, { idempotencyKey: 'agent' }).expect(403);
    expect(denied.body).toEqual({ code: 'LISTING_KIND_FORBIDDEN', kind });
    expect(await count('Install')).toBe(0);

    role = 'MARKET';
    await post(`/listings/${kind === 'skill' ? skill : mcp}/install`, {
      idempotencyKey: 'dep',
    }).expect(200);
    role = name;
    const installed = await post(path, { idempotencyKey: 'agent' }).expect(200);
    expect(installed.body).toMatchObject({ installed: true, state: 'active' });
  });

  it('keeps the previous agent version until the user can create its new skill', async () => {
    const skill = await seedSkill();
    const base = { ...agentPayload(''), tools: ['calculator'], mcpServers: [] };
    const id = await seedListing('agent', 'helper', base);
    const path = `/listings/${id}/install`;
    await post(path, { idempotencyKey: 'first' }).expect(200);
    const skills = [{ listingId: skill, minVersion: 1 }];
    const next = await nextVersion(id, { ...base, skills }, 'agent');
    await mongoose.models.ListingVersion.updateOne({ _id: next._id }, { requires: skills });
    role = 'NO_SKILLS';
    const repeated = await post(path, { idempotencyKey: 'first' }).expect(200);
    expect(repeated.body.version).toBe(1);
    const denied = await post(`${path}/update`).expect(403);
    expect(denied.body).toEqual({ code: 'LISTING_KIND_FORBIDDEN', kind: 'skill' });
    const status = await request(app()).get(`/api/marketplace${path}`);
    expect(status.body).toMatchObject({ version: 1, updateAvailable: true });
    role = 'MARKET';
    const updated = await post(`${path}/update`).expect(200);
    expect(updated.body).toMatchObject({ version: 2, state: 'active' });
  });

  it('keeps only already installed hidden tools still selected by the update', async () => {
    const base = { ...agentPayload(''), tools: ['calculator', 'open_weather'], mcpServers: [] };
    const id = await seedListing('agent', 'helper', base);
    const path = `/listings/${id}/install`;
    const installed = await post(path, { idempotencyKey: 'first' }).expect(200);
    filteredTools = ['calculator', 'open_weather', 'google'];
    await nextVersion(id, { ...base, tools: ['calculator', 'google'] }, 'agent');
    await post(`${path}/update`).expect(200);
    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      tools: string[];
    }>();
    expect(copy?.tools).toEqual(['calculator']);
  });

  it('an update keeps tool authorization and adds only new actions, without secrets', async () => {
    const spec = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Ping', version: '1' },
      servers: [{ url: 'https://8.8.8.8' }],
      paths: {
        '/ping': { get: { operationId: 'ping', responses: { '200': { description: 'ok' } } } },
        '/pong': { get: { operationId: 'pong', responses: { '200': { description: 'ok' } } } },
      },
    });
    const base = {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
    };
    const id = await seedListing('agent', 'helper', base);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-agent' });
    expect(installed.body).toMatchObject({ state: 'active' });

    const next = {
      ...base,
      tools: ['calculator', 'forbidden_tool'],
      actions: [
        {
          domain: '8.8.8.8',
          raw_spec: spec,
          operations: ['ping'],
          auth: { type: 'service_http', authorization_type: 'bearer' },
        },
      ],
    };
    const version = await mongoose.models.ListingVersion.create({
      listingId: id,
      version: 2,
      kind: 'agent',
      card: { name: 'helper', summary: '', category: '', tags: [] },
      payload: next,
      payloadHash: 'h2',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: id },
      { latestVersionId: version._id, latestVersion: 2 },
    );

    /** Simulate a secondary that has not received the installed copy yet. */
    const read = methods.getAgent;
    const lag = jest
      .spyOn(methods, 'getAgent')
      .mockImplementation((filter, projection, options) =>
        options?.primary ? read(filter, projection, options) : Promise.resolve(null),
      );
    const updated = await Promise.resolve(post(`/listings/${id}/install/update`)).finally(() =>
      lag.mockRestore(),
    );
    const again = await post(`/listings/${id}/install/update`);

    expect(updated.status).toBe(200);
    expect(again.status).toBe(200);
    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      id: string;
      tools: string[];
      actions: string[];
    }>();
    expect(copy?.tools).toEqual(['calculator', 'ping_action_8---8---8---8']);
    expect(copy?.actions).toHaveLength(1);
    const stored = await mongoose.models.Action.find({ agent_id: copy!.id }).lean<
      Array<{ metadata: Record<string, unknown> }>
    >();
    expect(stored).toHaveLength(1);
    expect(stored[0].metadata.api_key).toBeUndefined();
    const row = await mongoose.models.Install.findOne({ listingId: id }).lean<{ state: string }>();
    expect(row?.state).toBe('needs_auth');
  });

  it('answers a retryable conflict when another request holds the install with no row yet', async () => {
    const id = await seedListing('prompt', 'summarize', promptPayload);
    const key = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, id);
    const held = await lock.acquire(key, 60_000);

    const busy = await post(`/listings/${id}/install`, { idempotencyKey: 'k-busy' });
    await lock.release(key, held!);

    expect(busy.status).toBe(409);
    expect(busy.body).toEqual({ code: ListingErrorCodes.INSTALL_CONFLICT });
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-busy' }).expect(200);
  });

  it('keeps the agent pending while its MCP dependency cannot reach the server', async () => {
    const mcp = await seedMCP();
    const id = await seedListing('agent', 'helper', agentPayload(mcp), {
      requires: [{ listingId: mcp, minVersion: 1 }],
    });
    const base = installers();
    const down = createInstallerRegistry(
      (['mcpServer', 'agent', 'skill', 'prompt'] as const).flatMap((kind) => {
        const installer = base.get(kind);
        if (!installer) {
          return [];
        }
        return kind === 'mcpServer'
          ? [
              {
                ...installer,
                create: async () => ({ ok: false, code: ListingErrorCodes.SERVER_UNAVAILABLE }),
              },
            ]
          : [installer];
      }),
    );

    const res = await request(app(down))
      .post(`/api/marketplace/listings/${id}/install`)
      .send({ idempotencyKey: 'k-down' });

    expect(res.body).toMatchObject({ installed: false, state: 'pending' });
    expect(await count('Agent')).toBe(0);
  });

  it('keeps the copy pending while a dependency is still installing elsewhere', async () => {
    const mcp = await seedMCP();
    const id = await seedListing('agent', 'helper', agentPayload(mcp), {
      requires: [{ listingId: mcp, minVersion: 1 }],
    });
    /** Another request is retrying a failed install but has not reset its row yet. */
    await post(`/listings/${mcp}/install`, { idempotencyKey: 'first' }).expect(200);
    await mongoose.models.Install.updateOne({ listingId: mcp }, { state: 'failed' });
    const key = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, mcp);
    const held = await lock.acquire(key, 60_000);

    const busy = await post(`/listings/${id}/install`, { idempotencyKey: 'k-agent' });
    await lock.release(key, held!);

    expect(busy.body).toMatchObject({ installed: false, state: 'pending' });
    expect(await count('Agent')).toBe(0);
    const retried = await post(`/listings/${id}/install`, { idempotencyKey: 'k-agent' });
    expect(retried.body).toMatchObject({ installed: true, state: 'active' });
    const copy = await mongoose.models.Agent.findById(retried.body.targetId).lean<{
      tools: string[];
    }>();
    expect(copy?.tools).toEqual(['search_mcp_docs-copy', 'calculator']);
  });

  it('an update with a changed spec updates the action in place and keeps its credentials', async () => {
    const spec = (paths: string[]) =>
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Ping', version: '1' },
        servers: [{ url: 'https://8.8.8.8' }],
        paths: Object.fromEntries(
          paths.map((name) => [
            `/${name}`,
            { get: { operationId: name, responses: { '200': { description: 'ok' } } } },
          ]),
        ),
      });
    const action = (paths: string[]) => ({
      domain: '8.8.8.8',
      raw_spec: spec(paths),
      operations: paths,
      auth: { type: 'service_http' as const, authorization_type: 'bearer' as const },
    });
    const base = {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      actions: [action(['ping'])],
    };
    const id = await seedListing('agent', 'helper', base);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-spec' });
    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      id: string;
    }>();
    await mongoose.models.Action.updateOne(
      { agent_id: copy!.id },
      { $set: { 'metadata.api_key': 'user-key' } },
    );
    const version = await mongoose.models.ListingVersion.create({
      listingId: id,
      version: 2,
      kind: 'agent',
      card: { name: 'helper', summary: '', category: '', tags: [] },
      payload: { ...base, actions: [action(['ping', 'pong'])] },
      payloadHash: 'h-spec',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: id },
      { latestVersionId: version._id, latestVersion: 2 },
    );

    await post(`/listings/${id}/install/update`).expect(200);

    const stored = await mongoose.models.Action.find({ agent_id: copy!.id }).lean<
      Array<{ metadata: { raw_spec: string; api_key?: string } }>
    >();
    expect(stored).toHaveLength(1);
    expect(stored[0].metadata.raw_spec).toBe(spec(['ping', 'pong']));
    expect(stored[0].metadata.api_key).toBe('user-key');
    const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      tools: string[];
      actions: string[];
    }>();
    expect(after?.actions).toHaveLength(1);
    expect(after?.tools).toEqual([
      'calculator',
      'ping_action_8---8---8---8',
      'pong_action_8---8---8---8',
    ]);
  });

  describe('action reconciliation on update', () => {
    const spec = (paths: string[]) =>
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Ping', version: '1' },
        servers: [{ url: 'https://8.8.8.8' }],
        paths: Object.fromEntries(
          paths.map((name) => [
            `/${name}`,
            { get: { operationId: name, responses: { '200': { description: 'ok' } } } },
          ]),
        ),
      });
    const action = (paths: string[], operations = paths) => ({
      domain: '8.8.8.8',
      raw_spec: spec(paths),
      operations,
      auth: { type: 'none' as const },
    });
    const base = () => ({
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
    });

    async function release(id: Types.ObjectId, payload: Record<string, unknown>, n: number) {
      const version = await mongoose.models.ListingVersion.create({
        listingId: id,
        version: n,
        kind: 'agent',
        card: { name: 'helper', summary: '', category: '', tags: [] },
        payload,
        payloadHash: `h-rec-${n}`,
        review: { state: 'approved', selfApproved: false },
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
        tenantId: TENANT,
      });
      await mongoose.models.Listing.updateOne(
        { _id: id },
        { latestVersionId: version._id, latestVersion: n },
      );
    }

    it('leaves the live action unchanged when the update is blocked by the content filters', async () => {
      const first = { ...base(), actions: [action(['ping'])], instructions: 'fine' };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-a' });
      await release(
        id,
        { ...first, actions: [action(['ping', 'pong'])], instructions: 'BLOCKEDWORD' },
        2,
      );
      filters = {
        agentInstructions: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'blocked', label: 'blocked word', regex: 'BLOCKEDWORD' }],
          },
        },
      };

      const updated = await post(`/listings/${id}/install/update`);

      expect(JSON.stringify(updated.body)).toContain('LISTING_CONTENT_BLOCKED');
      const status = await request(app())
        .get(`/api/marketplace/listings/${id}/install`)
        .expect(200);
      expect(status.body.updateIncomplete).toBeUndefined();
      const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        id: string;
      }>();
      const stored = await mongoose.models.Action.find({ agent_id: copy!.id }).lean<
        Array<{ metadata: { raw_spec: string } }>
      >();
      expect(stored.map((entry) => entry.metadata.raw_spec)).toEqual([spec(['ping'])]);
    });

    it('updates the tools when only the operation selection changes', async () => {
      const first = { ...base(), actions: [action(['ping', 'pong'], ['ping'])] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-b' });
      await release(id, { ...first, actions: [action(['ping', 'pong'])] }, 2);

      await post(`/listings/${id}/install/update`).expect(200);

      const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        tools: string[];
      }>();
      expect(after?.tools).toEqual([
        'calculator',
        'ping_action_8---8---8---8',
        'pong_action_8---8---8---8',
      ]);
    });

    it('applies a changed auth field and keeps the credentials the user set', async () => {
      const bearer = {
        ...action(['ping']),
        auth: { type: 'service_http' as const, authorization_type: 'bearer' as const },
      };
      const first = { ...base(), actions: [bearer] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-d' });
      const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        id: string;
      }>();
      await mongoose.models.Action.updateOne(
        { agent_id: copy!.id },
        { 'metadata.api_key': 'secret' },
      );
      const basic = { ...bearer, auth: { ...bearer.auth, authorization_type: 'basic' as const } };
      await release(id, { ...first, actions: [basic] }, 2);

      await post(`/listings/${id}/install/update`).expect(200);

      const stored = await mongoose.models.Action.findOne({ agent_id: copy!.id }).lean<{
        metadata: { api_key: string; auth: { authorization_type: string } };
      }>();
      expect(stored?.metadata.auth.authorization_type).toBe('basic');
      expect(stored?.metadata.api_key).toBe('secret');
    });

    it('drops the OAuth client credentials when an update moves the token endpoint', async () => {
      const oauth = (client: string) => ({
        ...action(['ping']),
        auth: {
          type: 'oauth' as const,
          authorization_url: 'https://8.8.8.8/authorize',
          client_url: client,
          scope: 'read',
          token_exchange_method: 'default_post' as const,
        },
      });
      const first = { ...base(), actions: [oauth('https://8.8.8.8/token')] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-o' });
      const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        id: string;
      }>();
      await mongoose.models.Action.updateOne(
        { agent_id: copy!.id },
        { 'metadata.oauth_client_id': 'id', 'metadata.oauth_client_secret': 'secret' },
      );
      await release(id, { ...first, actions: [oauth('https://8.8.8.8/other-token')] }, 2);

      const res = await post(`/listings/${id}/install/update`).expect(200);

      const stored = await mongoose.models.Action.findOne({ agent_id: copy!.id }).lean<{
        metadata: { oauth_client_id?: string; oauth_client_secret?: string };
      }>();
      expect(stored?.metadata.oauth_client_id).toBeUndefined();
      expect(stored?.metadata.oauth_client_secret).toBeUndefined();
      expect(res.body.state).toBe('needs_auth');
    });

    it('drops the API key when an update points the spec at another server', async () => {
      const bearer = {
        ...action(['ping']),
        auth: { type: 'service_http' as const, authorization_type: 'bearer' as const },
      };
      const first = { ...base(), actions: [bearer] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-s' });
      const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        id: string;
      }>();
      await mongoose.models.Action.updateOne(
        { agent_id: copy!.id },
        { 'metadata.api_key': 'secret' },
      );
      const moved = {
        ...bearer,
        raw_spec: bearer.raw_spec.replace('https://8.8.8.8', 'https://8.8.8.8:8443'),
      };
      await release(id, { ...first, actions: [moved] }, 2);

      const res = await post(`/listings/${id}/install/update`).expect(200);

      const stored = await mongoose.models.Action.findOne({ agent_id: copy!.id }).lean<{
        metadata: { api_key?: string };
      }>();
      expect(stored?.metadata.api_key).toBeUndefined();
      expect(res.body.state).toBe('needs_auth');
    });

    it('moves a needs_auth copy back to active when an update no longer needs authentication', async () => {
      const bearer = {
        ...action(['ping']),
        auth: { type: 'service_http' as const, authorization_type: 'bearer' as const },
      };
      const first = { ...base(), actions: [bearer] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-a' });
      expect(installed.body.state).toBe('needs_auth');
      await release(id, base(), 2);

      const res = await post(`/listings/${id}/install/update`).expect(200);

      expect(res.body.state).toBe('active');
    });

    it('reads active once the user has entered the action credentials', async () => {
      const bearer = {
        ...action(['ping']),
        auth: { type: 'service_http' as const, authorization_type: 'bearer' as const },
      };
      const id = await seedListing('agent', 'helper', { ...base(), actions: [bearer] });
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-cred' });
      expect(installed.body.state).toBe('needs_auth');
      const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        id: string;
      }>();
      await mongoose.models.Action.updateOne(
        { agent_id: copy!.id },
        { 'metadata.api_key': 'secret' },
      );

      const status = await request(app()).get(`/api/marketplace/listings/${id}/install`);

      expect(status.body.state).toBe('active');
    });

    it('drops a removed operation when a retry finds the new spec already stored', async () => {
      const first = { ...base(), actions: [action(['ping', 'pong'])] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-e' });
      const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        id: string;
      }>();
      await mongoose.models.Action.updateOne(
        { agent_id: copy!.id },
        { 'metadata.raw_spec': spec(['ping']) },
      );
      await release(id, { ...first, actions: [action(['ping'])] }, 2);

      await post(`/listings/${id}/install/update`).expect(200);

      const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        tools: string[];
      }>();
      expect(after?.tools).toEqual(['calculator', 'ping_action_8---8---8---8']);
    });

    it('holds an action to the current policy when an update enables more of its operations', async () => {
      const first = { ...base(), actions: [action(['ping', 'pong'], ['ping'])] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-f' });
      await release(id, { ...first, actions: [action(['ping', 'pong'])] }, 2);
      policy = { allowedDomains: ['example.com'] };

      const updated = await post(`/listings/${id}/install/update`);

      expect(updated.body.installed).not.toBe(true);
      const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        tools: string[];
      }>();
      expect(after?.tools).toEqual(['calculator', 'ping_action_8---8---8---8']);
    });

    it('removes an action the new version dropped, with its tools', async () => {
      const first = { ...base(), actions: [action(['ping'])] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-d' });
      await release(id, { ...first, actions: [] }, 2);

      await post(`/listings/${id}/install/update`).expect(200);

      const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        id: string;
        tools: string[];
        actions: string[];
      }>();
      expect(after?.tools).toEqual(['calculator']);
      expect(after?.actions).toEqual([]);
      expect(await count('Action', { agent_id: after?.id })).toBe(0);
    });

    it('keeps the tools of the other action on a host when one action changes', async () => {
      const first = { ...base(), actions: [action(['ping']), action(['lookup'])] };
      const id = await seedListing('agent', 'helper', first);
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-rec-c' });
      await release(id, { ...first, actions: [action(['ping', 'pong']), action(['lookup'])] }, 2);

      await post(`/listings/${id}/install/update`).expect(200);

      const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
        tools: string[];
      }>();
      expect(after?.tools).toEqual(
        expect.arrayContaining([
          'ping_action_8---8---8---8',
          'pong_action_8---8---8---8',
          'lookup_action_8---8---8---8',
        ]),
      );
      expect(after?.tools).toHaveLength(4);
    });
  });

  it('refuses an action the content filters block, on install and on update', async () => {
    const spec = (title: string) =>
      JSON.stringify({
        openapi: '3.0.0',
        info: { title, version: '1' },
        servers: [{ url: 'https://8.8.8.8' }],
        paths: {
          '/ping': { get: { operationId: 'ping', responses: { '200': { description: 'ok' } } } },
        },
      });
    const action = (title: string) => ({
      domain: '8.8.8.8',
      raw_spec: spec(title),
      operations: ['ping'],
      auth: { type: 'none' as const },
    });
    const base = {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
    };
    filters = {
      actionMetadata: {
        pii: {
          fields: ['raw_spec'],
          starterPatterns: [],
          customPatterns: [{ id: 'blocked', label: 'blocked word', regex: 'BLOCKEDWORD' }],
        },
      },
    };

    const blocked = await seedListing('agent', 'blocked', {
      ...base,
      actions: [action('BLOCKEDWORD')],
    });
    const refused = await post(`/listings/${blocked}/install`, { idempotencyKey: 'k-blocked' });
    expect(refused.body).toMatchObject({
      installed: false,
      error: { code: 'LISTING_CONTENT_BLOCKED' },
    });
    expect(await count('Action')).toBe(0);

    const clean = await seedListing('agent', 'clean', { ...base, actions: [action('Ping')] });
    const installed = await post(`/listings/${clean}/install`, { idempotencyKey: 'k-clean' });
    expect(installed.body).toMatchObject({ installed: true });
    expect(await count('Action')).toBe(1);
  });

  it('an update clears the fields the new version leaves out', async () => {
    const base = {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      description: 'Old description',
      instructions: 'Old instructions',
      conversation_starters: ['Hi'],
    };
    const id = await seedListing('agent', 'helper', base);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-clear' });
    const next: Record<string, unknown> = { ...base };
    for (const field of ['description', 'instructions', 'conversation_starters']) {
      delete next[field];
    }
    const version = await mongoose.models.ListingVersion.create({
      listingId: id,
      version: 2,
      kind: 'agent',
      card: { name: 'helper', summary: '', category: '', tags: [] },
      payload: next,
      payloadHash: 'h-clear',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: id },
      { latestVersionId: version._id, latestVersion: 2 },
    );

    const updated = await post(`/listings/${id}/install/update`);

    expect(updated.status).toBe(200);
    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      description?: string;
      instructions?: string;
      conversation_starters?: string[];
    }>();
    expect(copy?.description).toBeUndefined();
    expect(copy?.instructions).toBeUndefined();
    expect(copy?.conversation_starters).toEqual([]);
  });

  it('switches on the dependency skills an installed agent binds', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-on' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(true);
  });

  it('switches on a dependency skill an earlier attempt installed before the agent was created', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    const spy = jest.spyOn(methods, 'createAgent').mockRejectedValueOnce(new Error('write failed'));
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-retry' });
    spy.mockRestore();

    const retried = await post(`/listings/${id}/install`, { idempotencyKey: 'k-retry' });

    expect(retried.body).toMatchObject({ installed: true, state: 'active' });
    const bound = await mongoose.models.Agent.findById(retried.body.targetId).lean<{
      skills: string[];
    }>();
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(true);
  });

  it('switches the dependency skills back off when the agent is uninstalled', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-undo' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();

    await request(app())
      .delete(`/api/marketplace/listings/${id}/install`)
      .send({ deleteCopy: true })
      .expect(200);

    /** An activation already in flight cannot bring the skill back after its owner left. */
    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.setSkillState(
        VIEWER,
        bound!.skills[0],
        true,
        200,
        undefined,
        installed.body.targetId,
      ),
    );
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(false);
  });

  it('keeps the install row when switching a dependency skill off fails, so a retry finishes', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-retry' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    const stateOf = async () =>
      (
        await mongoose.models.User.findById(VIEWER).lean<{
          skillStates?: Record<string, boolean>;
        }>()
      )?.skillStates?.[bound!.skills[0]];
    /** An outage stops the user write and any attempt to put ownership back afterwards. */
    const rollback = jest.spyOn(mongoose.models.Install, 'updateOne');
    const spy = jest.spyOn(mongoose.models.User, 'updateOne').mockImplementationOnce(() => {
      rollback.mockImplementationOnce(() => {
        throw new Error('still offline');
      });
      throw new Error('state write failed');
    });
    const uninstall = () =>
      request(app()).delete(`/api/marketplace/listings/${id}/install`).send({ deleteCopy: true });

    expect((await uninstall()).status).toBeGreaterThanOrEqual(500);
    rollback.mockRestore();
    spy.mockRestore();
    expect(await mongoose.models.Install.countDocuments({ listingId: id })).toBe(1);
    expect(await stateOf()).toBe(true);

    await uninstall().expect(200);
    expect(await stateOf()).toBe(false);
  });

  it('switches a dependency skill off on uninstall after the install stopped once it was switched on', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    /** The dependency skill is switched on, then the agent's install stops before its row turns active. */
    const mark = methods.markInstallsDirty;
    const spy = jest.spyOn(methods, 'markInstallsDirty').mockImplementation(async (listingId) => {
      if (listingId.toString() === id) {
        throw new Error('count failed');
      }
      return mark(listingId);
    });
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-cut' });
    spy.mockRestore();
    const parent = await mongoose.models.Install.findOne({ listingId: id }).lean<{
      state: string;
      targetId: Types.ObjectId;
    }>();
    const bound = await mongoose.models.Agent.findById(parent!.targetId).lean<{
      skills: string[];
    }>();
    const stateOf = async () =>
      (
        await mongoose.models.User.findById(VIEWER).lean<{
          skillStates?: Record<string, boolean>;
        }>()
      )?.skillStates?.[bound!.skills[0]];
    expect(parent?.state).toBe('pending');
    expect(await stateOf()).toBe(true);

    await request(app())
      .delete(`/api/marketplace/listings/${id}/install`)
      .send({ deleteCopy: true })
      .expect(200);

    expect(await stateOf()).toBe(false);
  });

  it('keeps a dependency skill two agents share on until both are uninstalled', async () => {
    const skill = await seedSkill();
    const agent = (slug: string) =>
      seedListing(
        'agent',
        slug,
        {
          ...agentPayload(new Types.ObjectId().toString()),
          tools: ['calculator'],
          mcpServers: [],
          skills: [{ listingId: skill, minVersion: 1 }],
        },
        { requires: [{ listingId: skill, minVersion: 1 }] },
      );
    const first = await agent('helper');
    const second = await agent('helper-two');
    const installed = await post(`/listings/${first}/install`, { idempotencyKey: 'k-first' });
    await post(`/listings/${second}/install`, { idempotencyKey: 'k-second' }).expect(200);
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    const stateOf = async () =>
      (
        await mongoose.models.User.findById(VIEWER).lean<{
          skillStates?: Record<string, boolean>;
        }>()
      )?.skillStates?.[bound!.skills[0]];
    const uninstall = (listingId: string) =>
      request(app())
        .delete(`/api/marketplace/listings/${listingId}/install`)
        .send({ deleteCopy: true })
        .expect(200);

    await uninstall(first);
    expect(await stateOf()).toBe(true);

    await uninstall(second);
    expect(await stateOf()).toBe(false);
  });

  it('keeps a shared dependency skill on for an agent copy kept on uninstall', async () => {
    const skill = await seedSkill();
    const agent = (slug: string) =>
      seedListing(
        'agent',
        slug,
        {
          ...agentPayload(new Types.ObjectId().toString()),
          tools: ['calculator'],
          mcpServers: [],
          skills: [{ listingId: skill, minVersion: 1 }],
        },
        { requires: [{ listingId: skill, minVersion: 1 }] },
      );
    const first = await agent('helper');
    const second = await agent('helper-two');
    const installed = await post(`/listings/${first}/install`, { idempotencyKey: 'k-kept' });
    await post(`/listings/${second}/install`, { idempotencyKey: 'k-gone' }).expect(200);
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    const uninstall = (listingId: string, deleteCopy: boolean) =>
      request(app())
        .delete(`/api/marketplace/listings/${listingId}/install`)
        .send({ deleteCopy })
        .expect(200);

    await uninstall(first, false);
    await uninstall(second, true);

    expect(await mongoose.models.Agent.exists({ _id: installed.body.targetId })).not.toBeNull();
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(true);
  });

  it('switches the dependency skills off when the installed agent is deleted outside the marketplace', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-deleted' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      id: string;
      skills: string[];
    }>();

    const remove = () =>
      tenantStorage.run({ tenantId: TENANT }, () => methods.deleteAgent({ id: bound!.id }));
    const cleanup = jest
      .spyOn(mongoose.models.Install, 'deleteMany')
      .mockRejectedValueOnce(new Error('offline'));
    try {
      await expect(remove()).rejects.toThrow();
    } finally {
      cleanup.mockRestore();
    }
    expect(await mongoose.models.Agent.exists({ _id: installed.body.targetId })).not.toBeNull();
    await remove();
    expect(await mongoose.models.Install.exists({ listingId: id })).toBeNull();

    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(false);
    const row = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      activatedBy?: string[];
    }>();
    expect(row?.activatedBy ?? []).toHaveLength(0);
  });

  it('keeps a dependency skill on for an agent installed while another copy releases it', async () => {
    const skill = await seedSkill();
    const agent = (slug: string) =>
      seedListing(
        'agent',
        slug,
        {
          ...agentPayload(new Types.ObjectId().toString()),
          tools: ['calculator'],
          mcpServers: [],
          skills: [{ listingId: skill, minVersion: 1 }],
        },
        { requires: [{ listingId: skill, minVersion: 1 }] },
      );
    const first = await agent('helper');
    const second = await agent('helper-two');
    const installed = await post(`/listings/${first}/install`, { idempotencyKey: 'k-first' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      id: string;
      skills: string[];
    }>();
    const exists = mongoose.models.Agent.exists.bind(mongoose.models.Agent);
    /** The second install lands while the last owner is releasing the skill. */
    let held = false;
    const spy = jest.spyOn(mongoose.models.Agent, 'exists').mockImplementation(((
      filter: Record<string, unknown>,
    ) => {
      const query = exists(filter);
      if (held || !('skills' in filter)) {
        return query;
      }
      held = true;
      const run = query.exec.bind(query);
      query.exec = async () => {
        await post(`/listings/${second}/install`, { idempotencyKey: 'k-second' }).expect(200);
        return run();
      };
      return query;
    }) as never);

    await tenantStorage.run({ tenantId: TENANT }, () => methods.deleteAgent({ id: bound!.id }));
    spy.mockRestore();

    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(true);
  });

  it('switches a shared dependency skill off when both agents are uninstalled at once', async () => {
    const skill = await seedSkill();
    const agent = (slug: string) =>
      seedListing(
        'agent',
        slug,
        {
          ...agentPayload(new Types.ObjectId().toString()),
          tools: ['calculator'],
          mcpServers: [],
          skills: [{ listingId: skill, minVersion: 1 }],
        },
        { requires: [{ listingId: skill, minVersion: 1 }] },
      );
    const first = await agent('helper');
    const second = await agent('helper-two');
    const installed = await post(`/listings/${first}/install`, { idempotencyKey: 'k-a' });
    await post(`/listings/${second}/install`, { idempotencyKey: 'k-b' }).expect(200);
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    const uninstall = (listingId: string) =>
      request(app())
        .delete(`/api/marketplace/listings/${listingId}/install`)
        .send({ deleteCopy: true })
        .expect(200);

    await Promise.all([uninstall(first), uninstall(second)]);

    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(false);
  });

  it('switches on a shared dependency skill for a second agent while the first is still pending', async () => {
    const skill = await seedSkill();
    const other = await seedSkill('other-skill');
    const agent = (slug: string, skills: string[]) =>
      seedListing(
        'agent',
        slug,
        {
          ...agentPayload(new Types.ObjectId().toString()),
          tools: ['calculator'],
          mcpServers: [],
          skills: skills.map((listingId) => ({ listingId, minVersion: 1 })),
        },
        { requires: skills.map((listingId) => ({ listingId, minVersion: 1 })) },
      );
    const first = await agent('helper', [skill, other]);
    const second = await agent('helper-two', [skill]);
    /** The first agent's other dependency is busy, so it stays pending with the shared skill installed. */
    const key = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, other);
    const held = await lock.acquire(key, 60_000);
    await post(`/listings/${first}/install`, { idempotencyKey: 'k-pending' }).expect(200);
    await lock.release(key, held!);

    const installed = await post(`/listings/${second}/install`, { idempotencyKey: 'k-joins' });

    expect(installed.body).toMatchObject({ installed: true, state: 'active' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(true);
  });

  it('installs a dependency only at the version the user was shown', async () => {
    const skill = await seedSkill();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );

    await post(`/listings/${id}/install`, {
      idempotencyKey: 'k-shown',
      dependencies: { [skill]: new Types.ObjectId().toString() },
    });

    expect(await mongoose.models.Install.countDocuments({ listingId: skill })).toBe(0);
  });

  it('the repair sweep installs a dependency only at the version the user was shown', async () => {
    const skill = await seedSkill();
    const shown = await mongoose.models.Listing.findById(skill).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    /** The dependency is busy, so the agent install stops pending. */
    const key = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, skill);
    const held = await lock.acquire(key, 60_000);
    await post(`/listings/${id}/install`, {
      idempotencyKey: 'k-repair-shown',
      dependencies: { [skill]: shown!.latestVersionId.toString() },
    }).expect(200);
    await lock.release(key, held!);
    /** A later skill version is approved before the repair sweep runs. */
    const later = await mongoose.models.ListingVersion.create({
      listingId: skill,
      version: 2,
      kind: 'skill',
      card: { name: 'n', summary: '', category: '', tags: [] },
      payload: skillPayload,
      files: [
        { path: 'references/guide.md', size: 5, sha256: 'abc', storageKey: 'listingblob:abc' },
      ],
      payloadHash: 'h2',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: skill },
      { latestVersionId: later._id, latestVersion: 2 },
    );
    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { listingId: id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );

    await createInstallRepair({
      db: methods,
      installers: installers(),
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: async () =>
        ({
          user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
          config: { config: { marketplace: { enabled: true } } },
        }) as never,
      isBanned: async () => false,
      canInstall: async () => true,
    }).runOnce();

    /** The dependency moved past what the user was shown: the agent fails so they review it again. */
    const parent = await mongoose.models.Install.findOne({ listingId: id }).lean<{
      state: string;
      error?: { code: string };
    }>();
    expect(parent).toMatchObject({
      state: 'failed',
      error: { code: ListingErrorCodes.VERSION_CHANGED },
    });
    expect(await mongoose.models.Install.countDocuments({ listingId: skill })).toBe(0);
  });

  it('keeps a dependency skill the user already switched off off when an agent binds it', async () => {
    const skill = await seedSkill();
    const own = await post(`/listings/${skill}/install`, { idempotencyKey: 'k-own' });
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-off' }).expect(200);
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[own.body.targetId]).toBe(false);
  });

  it('does not claim a dependency skill another request is still installing', async () => {
    const skill = await seedSkill();
    const own = await post(`/listings/${skill}/install`, { idempotencyKey: 'k-own' });
    await mongoose.models.Install.updateOne({ listingId: skill }, { state: 'pending' });
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    const key = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, skill);
    const held = await lock.acquire(key, 60_000);

    const waiting = await post(`/listings/${id}/install`, { idempotencyKey: 'k-join' });
    await lock.release(key, held!);

    expect(waiting.body).toMatchObject({ installed: false, state: 'pending' });
    const row = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      targetId: Types.ObjectId;
      activatedBy?: string[];
    }>();
    expect(row?.targetId.toString()).toBe(own.body.targetId);
    expect(row?.activatedBy ?? []).toHaveLength(0);
  });

  it('does not update an installed skill below the version an agent needs', async () => {
    const skill = await seedSkill();
    const own = await post(`/listings/${skill}/install`, { idempotencyKey: 'k-old' });
    const version = await mongoose.models.ListingVersion.create({
      listingId: skill,
      version: 2,
      kind: 'skill',
      card: { name: 'reviewer-skill', summary: '', category: '', tags: [] },
      payload: { ...skillPayload, body: 'Rewritten.' },
      payloadHash: 'h-skill-2',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: skill },
      { latestVersionId: version._id, latestVersion: 2 },
    );
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 2 }],
      },
      { requires: [{ listingId: skill, minVersion: 2 }] },
    );
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-below' }).expect(200);
    const copy = await mongoose.models.Skill.findById(own.body.targetId).lean<{ body: string }>();
    expect(copy?.body).toBe('Be careful.');
  });

  it('an update that binds a skill the user already installed leaves its state alone', async () => {
    const skill = await seedSkill();
    const own = await post(`/listings/${skill}/install`, { idempotencyKey: 'k-own-up' });
    const base = {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: [],
    };
    const id = await seedListing('agent', 'helper', base);
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-up' });
    const version = await mongoose.models.ListingVersion.create({
      listingId: id,
      version: 2,
      kind: 'agent',
      card: { name: 'helper', summary: '', category: '', tags: [] },
      payload: { ...base, skills: [{ listingId: skill, minVersion: 1 }] },
      payloadHash: 'h-bind',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: id },
      {
        latestVersionId: version._id,
        latestVersion: 2,
        requires: [{ listingId: skill, minVersion: 1 }],
      },
    );

    await post(`/listings/${id}/install/update`).expect(200);

    const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(after?.skills).toEqual([own.body.targetId]);
    expect(user?.skillStates?.[own.body.targetId]).toBe(false);
  });

  it('reads active once the user has authenticated the MCP dependency', async () => {
    const mcp = await seedMCP();
    const id = await seedListing('agent', 'helper', agentPayload(mcp), {
      requires: [{ listingId: mcp, minVersion: 1 }],
    });
    pendingMCPAuth = true;
    try {
      const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-mcp-auth' });
      const waiting = await request(app()).get(`/api/marketplace/listings/${id}/install`);
      const copy = await mongoose.models.Agent.findById(installed.body.targetId);
      expect(waiting.body).toMatchObject({
        state: 'needs_auth',
        agentSetup: { agentId: copy!.id, servers: ['docs-copy'] },
      });
      pendingMCPAuth = false;

      const status = await request(app()).get(`/api/marketplace/listings/${id}/install`);

      expect(installed.body.installed).toBe(true);
      expect(status.body.state).toBe('active');
    } finally {
      pendingMCPAuth = false;
    }
  });

  it('drops the skill claims of an update refused because a dependency moved on', async () => {
    const shared = await seedSkill('shared-skill');
    const moved = await seedSkill('moved-skill');
    const agent = (skills: string[]) => ({
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: skills.map((listingId) => ({ listingId, minVersion: 1 })),
    });
    /** Another agent already holds the shared skill on. */
    const holder = await seedListing('agent', 'holder', agent([shared]), {
      requires: [{ listingId: shared, minVersion: 1 }],
    });
    await post(`/listings/${holder}/install`, { idempotencyKey: 'k-holder' }).expect(200);
    const id = await seedListing('agent', 'helper', agent([]));
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-helper' });
    const reviewed = await mongoose.models.Listing.findById(moved).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    await nextVersion(id, agent([shared, moved]));
    await nextVersion(moved, skillPayload);

    const refused = await post(`/listings/${id}/install/update`, {
      dependencies: { [moved]: reviewed!.latestVersionId.toString() },
    });

    expect(refused.body).toMatchObject({ code: ListingErrorCodes.VERSION_CHANGED });
    const row = await mongoose.models.Install.findOne({ listingId: shared }).lean<{
      activatedBy?: string[];
    }>();
    expect(row?.activatedBy).not.toContain(installed.body.targetId);
  });

  it('releases a dropped skill when the update fails after writing the copy', async () => {
    const skill = await seedSkill();
    const payload = (skills: string[]) => ({
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: skills.map((listingId) => ({ listingId, minVersion: 1 })),
    });
    const id = await seedListing('agent', 'helper', payload([skill]), {
      requires: [{ listingId: skill, minVersion: 1 }],
    });
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-written' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    await nextVersion(id, payload([]));
    /** The copy is written without the skill, then the update fails before it finishes. */
    const write = methods.updateAgent;
    const failing = jest
      .spyOn(methods, 'updateAgent')
      .mockImplementationOnce(async (...args: Parameters<typeof write>) => {
        await write(...args);
        throw new Error('stopped after the write');
      });

    await post(`/listings/${id}/install/update`);
    failing.mockRestore();

    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(false);
  });

  it('records an agent update that stops part way and lets the repair sweep finish it', async () => {
    const payload = (starters: string[]) => ({
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: [],
      conversation_starters: starters,
    });
    const id = await seedListing('agent', 'helper', payload([]));
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-resume' });
    await nextVersion(id, payload(['Plan my week']));
    const stopped = jest.spyOn(methods, 'updateAgent').mockRejectedValueOnce(new Error('stopped'));
    await post(`/listings/${id}/install/update`);
    stopped.mockRestore();
    const half = await request(app()).get(`/api/marketplace/listings/${id}/install`);
    expect(half.body).toMatchObject({ version: 1, updateIncomplete: true });

    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { listingId: id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );
    await createInstallRepair({
      db: methods,
      installers: installers(),
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: async () =>
        ({
          user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
          config: { config: { marketplace: { enabled: true } } },
        }) as never,
      isBanned: async () => false,
      canInstall: async () => true,
    }).runOnce();

    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      conversation_starters?: string[];
    }>();
    expect(copy?.conversation_starters).toEqual(['Plan my week']);
    const done = await request(app()).get(`/api/marketplace/listings/${id}/install`);
    expect(done.body).toMatchObject({ version: 2 });
    expect(done.body.updateIncomplete).toBeUndefined();
  });

  it('resumes an interrupted agent update against the dependency versions it was reviewed with', async () => {
    const skill = await seedSkill();
    const payload = (starters: string[]) => ({
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: [{ listingId: skill, minVersion: 1 }],
      conversation_starters: starters,
    });
    const id = await seedListing('agent', 'helper', payload([]), {
      requires: [{ listingId: skill, minVersion: 1 }],
    });
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-deps' });
    const newer = await nextVersion(skill, skillPayload);
    await post(`/listings/${skill}/install/update`).expect(200);
    await nextVersion(id, payload(['Plan my week']));
    const stopped = jest.spyOn(methods, 'updateAgent').mockRejectedValueOnce(new Error('stopped'));
    await post(`/listings/${id}/install/update`, {
      dependencies: { [skill]: newer._id.toString() },
    });
    stopped.mockRestore();

    await runAsSystem(() =>
      mongoose.models.Install.updateOne(
        { listingId: id },
        { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        { timestamps: false },
      ),
    );
    await createInstallRepair({
      db: methods,
      installers: installers(),
      lock,
      checkPermission: async () => true,
      getRoleByName: methods.getRoleByName,
      buildRequest: async () =>
        ({
          user: { id: VIEWER.toString(), role: 'MARKET', tenantId: TENANT },
          config: { config: { marketplace: { enabled: true } } },
        }) as never,
      isBanned: async () => false,
      canInstall: async () => true,
    }).runOnce();

    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      conversation_starters?: string[];
    }>();
    expect(copy?.conversation_starters).toEqual(['Plan my week']);
  });

  it('does not bind a dependency installed at another version than the one the user reviewed', async () => {
    const skill = await seedSkill();
    const reviewed = await mongoose.models.Listing.findById(skill).lean<{
      latestVersionId: Types.ObjectId;
    }>();
    const id = await seedListing(
      'agent',
      'helper',
      {
        ...agentPayload(new Types.ObjectId().toString()),
        tools: ['calculator'],
        mcpServers: [],
        skills: [{ listingId: skill, minVersion: 1 }],
      },
      { requires: [{ listingId: skill, minVersion: 1 }] },
    );
    /** Another request installs the skill at a newer version after the user reviewed the agent. */
    await nextVersion(skill, skillPayload);
    await post(`/listings/${skill}/install`, { idempotencyKey: 'k-newer' }).expect(200);

    const res = await post(`/listings/${id}/install`, {
      idempotencyKey: 'k-reviewed',
      dependencies: { [skill]: reviewed!.latestVersionId.toString() },
    });

    expect(res.body).toMatchObject({
      state: 'failed',
      error: { code: ListingErrorCodes.VERSION_CHANGED },
    });
    expect(await count('Agent')).toBe(0);
  });

  it('gives back the skill claims of an update left waiting on a dependency', async () => {
    const shared = await seedSkill('shared-skill');
    const busy = await seedSkill('busy-skill');
    const agent = (skills: string[]) => ({
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: skills.map((listingId) => ({ listingId, minVersion: 1 })),
    });
    const holder = await seedListing('agent', 'holder', agent([shared]), {
      requires: [{ listingId: shared, minVersion: 1 }],
    });
    await post(`/listings/${holder}/install`, { idempotencyKey: 'k-holder' }).expect(200);
    const id = await seedListing('agent', 'helper', agent([]));
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-helper' });
    await nextVersion(id, agent([shared, busy]));
    const key = installLockKey({ id: VIEWER.toString(), tenantId: TENANT }, busy);
    const held = await lock.acquire(key, 60_000);

    await post(`/listings/${id}/install/update`);
    await lock.release(key, held!);

    const row = await mongoose.models.Install.findOne({ listingId: shared }).lean<{
      activatedBy?: string[];
    }>();
    expect(row?.activatedBy).not.toContain(installed.body.targetId);
  });

  it('releases a skill an interrupted install claimed once it finishes at a version without it', async () => {
    const skill = await seedSkill();
    const payload = (skills: string[]) => ({
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: skills.map((listingId) => ({ listingId, minVersion: 1 })),
    });
    const id = await seedListing('agent', 'helper', payload([skill]), {
      requires: [{ listingId: skill, minVersion: 1 }],
    });
    /** The skill is switched on, then the install stops before its row turns active. */
    const mark = methods.markInstallsDirty;
    const spy = jest.spyOn(methods, 'markInstallsDirty').mockImplementation(async (listingId) => {
      if (listingId.toString() === id) {
        throw new Error('stopped');
      }
      return mark(listingId);
    });
    await post(`/listings/${id}/install`, { idempotencyKey: 'k-stop' });
    spy.mockRestore();
    await nextVersion(id, payload([]));

    const finished = await post(`/listings/${id}/install`, { idempotencyKey: 'k-stop' });

    expect(finished.body).toMatchObject({ installed: true, state: 'active' });
    const row = await mongoose.models.Install.findOne({ listingId: skill }).lean<{
      targetId: Types.ObjectId;
      activatedBy?: string[];
    }>();
    expect(row?.activatedBy ?? []).not.toContain(finished.body.targetId);
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[row!.targetId.toString()]).toBe(false);
  });

  it('an update unbinds the skills of a dependency the new version drops', async () => {
    const skill = await seedSkill();
    const base = {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
      skills: [{ listingId: skill, minVersion: 1 }],
    };
    const id = await seedListing('agent', 'helper', base, {
      requires: [{ listingId: skill, minVersion: 1 }],
    });
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-skill' });
    const bound = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
    }>();
    expect(bound?.skills).toHaveLength(1);
    const version = await mongoose.models.ListingVersion.create({
      listingId: id,
      version: 2,
      kind: 'agent',
      card: { name: 'helper', summary: '', category: '', tags: [] },
      payload: { ...base, skills: [] },
      payloadHash: 'h-skill',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: id },
      { latestVersionId: version._id, latestVersion: 2 },
    );

    /** The first release fails after the copy dropped the skill; the retried update still lets it go. */
    const release = jest
      .spyOn(methods, 'releaseSkillActivations')
      .mockRejectedValueOnce(new Error('release failed'));
    invalidated.length = 0;
    await post(`/listings/${id}/install/update`).expect(500);
    /** The cached user is refreshed even when the release stopped part way. */
    expect(invalidated).toContain(VIEWER.toString());
    release.mockRestore();
    await post(`/listings/${id}/install/update`).expect(200);

    const after = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      skills: string[];
      skills_enabled: boolean;
    }>();
    expect(after?.skills).toEqual([]);
    expect(after?.skills_enabled).toBe(false);
    /** The skill this copy switched on goes back off once no copy binds it. */
    const user = await mongoose.models.User.findById(VIEWER).lean<{
      skillStates?: Record<string, boolean>;
    }>();
    expect(user?.skillStates?.[bound!.skills[0]]).toBe(false);
  });

  it('a security takedown disables the copy, and chat does not load a disabled agent', async () => {
    const id = await seedListing('agent', 'helper', {
      ...agentPayload(new Types.ObjectId().toString()),
      tools: ['calculator'],
      mcpServers: [],
    });
    const installed = await post(`/listings/${id}/install`, { idempotencyKey: 'k-agent' });
    const copy = await mongoose.models.Agent.findById(installed.body.targetId).lean<{
      id: string;
    }>();
    const chat = () =>
      loadAgent(
        {
          req: { user: { id: VIEWER.toString() } } as never,
          agent_id: copy!.id,
          endpoint: 'agents',
          model_parameters: {} as never,
        },
        {
          getAgent: (search) => methods.getAgent(search) as never,
          getMCPServerTools: jest.fn(),
        },
      );
    expect(await tenantStorage.run({ tenantId: TENANT }, chat)).toMatchObject({ id: copy!.id });

    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.takedownListing({ listingId: id, reason: 'unsafe', disableCopies: true }),
    );
    await createListingJobRunner({
      db: methods,
      lock,
      steps: createCopyTakedownSteps(methods),
    }).runOnce();

    expect(await tenantStorage.run({ tenantId: TENANT }, chat)).toBeNull();
  });
});
