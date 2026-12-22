import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  LEGACY_SLACK_ACTIVE_APP_INDEX,
  migrateSlackWorkspaceAppIndex,
} from './slackWorkspaceIndexes';
import { SLACK_APP_OWNER_PARTITION } from '~/models/slackWorkspace';

let mongo: MongoMemoryServer;
const workspaces = () => mongoose.connection.db!.collection('slackworkspaces');
const generations = () => mongoose.connection.db!.collection('slackinstallgenerations');

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

afterEach(() => jest.restoreAllMocks());

it('previews absent collections without creating them', async () => {
  expect(await migrateSlackWorkspaceAppIndex(mongoose.connection, { dryRun: true })).toEqual({
    ownerIndex: false,
    legacyIndex: false,
    backfilledOwners: 0,
  });
  expect(await mongoose.connection.db!.listCollections().toArray()).toEqual([]);
});

it('backfills active app owners, retires slack_active_app, preserves unrelated indexes, and is idempotent', async () => {
  await workspaces().insertMany([
    { appId: 'A1', teamId: 'T1', tenantId: 'org-a', status: 'active' },
    { appId: 'A2', teamId: 'T2', status: 'active' },
    { appId: 'A3', teamId: 'T3', tenantId: 'org-b', status: 'disconnected' },
  ]);
  await workspaces().createIndex(
    { appId: 1 },
    {
      unique: true,
      partialFilterExpression: { status: 'active' },
      name: LEGACY_SLACK_ACTIVE_APP_INDEX,
    },
  );
  await workspaces().createIndex({ teamId: 1 }, { name: 'custom_team' });

  await expect(
    migrateSlackWorkspaceAppIndex(mongoose.connection, { dryRun: true }),
  ).resolves.toEqual({
    ownerIndex: false,
    legacyIndex: true,
    backfilledOwners: 2,
  });
  expect(await workspaces().indexExists(LEGACY_SLACK_ACTIVE_APP_INDEX)).toBe(true);

  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).resolves.toEqual({
    ownerIndex: true,
    legacyIndex: false,
    backfilledOwners: 2,
  });
  expect(await workspaces().indexExists(LEGACY_SLACK_ACTIVE_APP_INDEX)).toBe(false);
  expect(await workspaces().indexExists('custom_team')).toBe(true);
  expect(await generations().indexExists('partition_1_appId_1')).toBe(true);

  const owners = await generations()
    .find({ partition: SLACK_APP_OWNER_PARTITION })
    .sort({ appId: 1 })
    .toArray();
  expect(owners).toMatchObject([
    { partition: SLACK_APP_OWNER_PARTITION, appId: 'A1', ownerTenant: 'org-a' },
    { partition: SLACK_APP_OWNER_PARTITION, appId: 'A2', ownerTenant: '_' },
  ]);

  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).resolves.toEqual({
    ownerIndex: true,
    legacyIndex: false,
    backfilledOwners: 0,
  });
});

it('refuses when multiple tenants hold active workspaces for one app', async () => {
  await workspaces().insertMany([
    { appId: 'A1', teamId: 'T1', tenantId: 'org-a', status: 'active' },
    { appId: 'A1', teamId: 'T2', tenantId: 'org-b', status: 'active' },
  ]);
  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).rejects.toThrow(
    'Multiple tenants hold active workspaces',
  );
});

it('refuses when an existing owner sentinel conflicts with an active workspace tenant', async () => {
  await workspaces().insertOne({ appId: 'A1', teamId: 'T1', tenantId: 'org-a', status: 'active' });
  await workspaces().createIndex(
    { appId: 1 },
    {
      unique: true,
      partialFilterExpression: { status: 'active' },
      name: LEGACY_SLACK_ACTIVE_APP_INDEX,
    },
  );
  await generations().insertOne({
    partition: SLACK_APP_OWNER_PARTITION,
    appId: 'A1',
    ownerTenant: 'org-b',
    revision: 'r1',
    writes: 1,
  });
  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).rejects.toThrow(
    'conflicts with active workspace tenant',
  );
  expect(await workspaces().indexExists(LEGACY_SLACK_ACTIVE_APP_INDEX)).toBe(true);
});

it('retains slack_active_app if creating the replacement owner index fails, and resumes if dropping fails', async () => {
  await workspaces().createIndex(
    { appId: 1 },
    {
      unique: true,
      partialFilterExpression: { status: 'active' },
      name: LEGACY_SLACK_ACTIVE_APP_INDEX,
    },
  );
  jest
    .spyOn(mongoose.mongo.Collection.prototype, 'createIndex')
    .mockRejectedValueOnce(new Error('denied'));
  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).rejects.toThrow('denied');
  expect(await workspaces().indexExists(LEGACY_SLACK_ACTIVE_APP_INDEX)).toBe(true);

  jest
    .spyOn(mongoose.mongo.Collection.prototype, 'dropIndex')
    .mockRejectedValueOnce(new Error('drop-denied'));
  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).rejects.toThrow('drop-denied');
  expect(await workspaces().indexExists(LEGACY_SLACK_ACTIVE_APP_INDEX)).toBe(true);
  expect(await generations().indexExists('partition_1_appId_1')).toBe(true);

  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).resolves.toEqual({
    ownerIndex: true,
    legacyIndex: false,
    backfilledOwners: 0,
  });
});

it('refuses a custom global active-app unique index instead of claiming success', async () => {
  await workspaces().createIndex(
    { appId: 1 },
    { unique: true, partialFilterExpression: { status: 'active' }, name: 'custom_active_app' },
  );
  await expect(migrateSlackWorkspaceAppIndex(mongoose.connection)).rejects.toThrow(
    'Unexpected global Slack active-app index',
  );
  expect(await workspaces().indexExists('custom_active_app')).toBe(true);
});
