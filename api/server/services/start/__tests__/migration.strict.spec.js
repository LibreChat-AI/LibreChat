const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  logger,
  createModels,
  createMethods,
  runAsSystem,
  tenantStorage,
  getTenantId,
  SYSTEM_TENANT_ID,
} = require('@librechat/data-schemas');
const { AccessRoleIds, PrincipalType, ResourceType } = require('librechat-data-provider');

jest.mock('../../../../../config/connect', () => jest.fn().mockResolvedValue(true));

const { checkMigrations } = require('../migration');
const { bulkUpdateResourcePermissions } = require('~/server/services/PermissionService');
const {
  migrateAgentPermissionsEnhanced,
} = require('../../../../../config/migrate-agent-permissions');
const {
  migrateToPromptGroupPermissions,
} = require('../../../../../config/migrate-prompt-permissions');

let mongo;
let methods;
let resources;
const originalStrict = process.env.TENANT_ISOLATION_STRICT;

beforeAll(async () => {
  process.env.TENANT_ISOLATION_STRICT = 'true';
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  await runAsSystem(async () => methods.seedDefaultRoles());
});

beforeEach(async () => {
  await runAsSystem(async () => {
    await Promise.all([
      mongoose.models.Agent.deleteMany({}),
      mongoose.models.PromptGroup.deleteMany({}),
      mongoose.models.AclEntry.deleteMany({}),
      mongoose.connection.db.collection('projects').deleteMany({}),
    ]);
  });
  resources = [];
  for (const tenantId of [undefined, 'tenant-a', 'tenant-b']) {
    const create = async () => {
      const author = new mongoose.Types.ObjectId();
      const agent = await mongoose.models.Agent.create({
        id: `agent-${tenantId ?? 'platform'}`,
        name: 'Legacy agent',
        author,
        provider: 'openAI',
        model: 'gpt-4',
        isCollaborative: true,
      });
      const group = await mongoose.models.PromptGroup.create({
        name: 'Legacy prompt group',
        author,
        authorName: 'Author',
        productionId: new mongoose.Types.ObjectId(),
      });
      resources.push({ agent, group, tenantId, author });
    };
    if (tenantId) {
      await tenantStorage.run({ tenantId }, create);
    } else {
      await runAsSystem(create);
    }
  }
  await mongoose.connection.db.collection('projects').insertOne({
    name: 'instance',
    agentIds: resources.map(({ agent }) => agent.id),
    promptGroupIds: resources.map(({ group }) => group._id),
  });
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
  if (originalStrict === undefined) {
    delete process.env.TENANT_ISOLATION_STRICT;
  } else {
    process.env.TENANT_ISOLATION_STRICT = originalStrict;
  }
});

it.each([undefined, 'tenant-a'])(
  'checks every tenant under strict isolation (caller: %s)',
  async (tenantId) => {
    const warn = jest.spyOn(logger, 'warn');
    const error = jest.spyOn(logger, 'error');
    await tenantStorage.run({ tenantId }, async () => {
      await checkMigrations();
      expect(getTenantId()).toBe(tenantId);
    });

    expect(warn).toHaveBeenCalledWith(
      'Agent permissions migration required',
      expect.objectContaining({ totalToMigrate: 3, globalViewAccess: 3 }),
    );
    expect(warn).toHaveBeenCalledWith(
      'Prompt permissions migration required',
      expect.objectContaining({ totalToMigrate: 3, globalViewAccess: 3 }),
    );
    expect(error).not.toHaveBeenCalled();
  },
);

it('counts only owner grants when the database rejects public agent grants', async () => {
  const db = mongoose.connection.db;
  await db
    .collection('agents')
    .updateOne({ id: resources[0].agent.id }, { $set: { isCollaborative: true } });
  // MongoDB rejects collMod while the collection is building indexes.
  await mongoose.models.AclEntry.init();
  const collMod = mongoose.models.AclEntry.collection.name;
  await db.command({ collMod, validator: { principalType: { $ne: PrincipalType.PUBLIC } } });
  try {
    const result = await migrateAgentPermissionsEnhanced({ dryRun: false });
    expect(result).toMatchObject({
      errors: 3,
      migrated: 0,
      ownerGrants: 3,
      publicViewGrants: 0,
      publicEditGrants: 0,
    });
  } finally {
    await db.command({ collMod, validator: {} });
  }
});

it.each([
  ['agents', migrateAgentPermissionsEnhanced, ResourceType.AGENT, 'agent'],
  ['prompt groups', migrateToPromptGroupPermissions, ResourceType.PROMPTGROUP, 'group'],
])(
  'migrates %s into each resource tenant, not the system partition',
  async (_name, migrate, resourceType, resourceKey) => {
    const preview = await migrate({ dryRun: true });
    expect(preview.summary.total).toBe(3);
    expect(await runAsSystem(async () => mongoose.models.AclEntry.countDocuments({}))).toBe(0);

    const result = await migrate({ dryRun: false });
    expect(result).toMatchObject({ migrated: 3, errors: 0, ownerGrants: 3 });
    for (const resource of resources) {
      const entries = await runAsSystem(async () =>
        mongoose.models.AclEntry.find({
          resourceType,
          resourceId: resource[resourceKey]._id,
        }).lean(),
      );
      expect(entries).toHaveLength(2);
      for (const entry of entries) {
        expect(entry.tenantId).toBe(resource.tenantId);
      }
      expect(
        entries.find((entry) => entry.principalType === PrincipalType.USER).principalId,
      ).toEqual(resource.author);
      expect(entries.some((entry) => entry.principalType === PrincipalType.PUBLIC)).toBe(true);
    }
    const rerun = await migrate({ dryRun: false });
    expect(rerun).toMatchObject({ migrated: 0, errors: 0 });
  },
);

it.each([
  [
    'agents',
    migrateAgentPermissionsEnhanced,
    ResourceType.AGENT,
    'agent',
    AccessRoleIds.AGENT_OWNER,
    'Agent permissions migration required',
  ],
  [
    'prompt groups',
    migrateToPromptGroupPermissions,
    ResourceType.PROMPTGROUP,
    'group',
    AccessRoleIds.PROMPTGROUP_OWNER,
    'Prompt permissions migration required',
  ],
])(
  'leaves the access of %s that a group owns as it is on a later run',
  async (_name, migrate, resourceType, resourceKey, accessRoleId, warning) => {
    const read = async () =>
      runAsSystem(async () =>
        mongoose.models.AclEntry.find({ resourceType }).sort({ resourceId: 1 }).lean(),
      );
    await migrate({ dryRun: false });
    for (const resource of resources) {
      await tenantStorage.run({ tenantId: resource.tenantId ?? SYSTEM_TENANT_ID }, async () =>
        bulkUpdateResourcePermissions({
          resourceType,
          resourceId: resource[resourceKey]._id,
          grantedBy: resource.author,
          updatedPrincipals: [
            { type: PrincipalType.GROUP, id: new mongoose.Types.ObjectId(), accessRoleId },
          ],
          revokedPrincipals: [
            { type: PrincipalType.USER, id: resource.author },
            { type: PrincipalType.PUBLIC, id: null },
          ],
        }),
      );
    }
    const before = await read();
    expect(before.map((entry) => entry.principalType)).toEqual(Array(3).fill(PrincipalType.GROUP));

    const warn = jest.spyOn(logger, 'warn');
    await checkMigrations();
    expect(warn).not.toHaveBeenCalledWith(warning, expect.anything());
    expect((await migrate({ dryRun: true })).summary.total).toBe(0);
    expect(await migrate({ dryRun: false })).toMatchObject({ migrated: 0, errors: 0 });
    expect(await read()).toEqual(before);
  },
);
