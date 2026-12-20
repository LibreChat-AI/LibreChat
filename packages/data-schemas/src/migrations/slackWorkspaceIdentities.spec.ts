import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { workspaceIdentityChannelId } from 'librechat-data-provider';
import { migrateSlackWorkspaceIdentities } from './slackWorkspaceIdentities';
import { SLACK_WORKSPACE_IDENTITY_INDEX } from '~/models/channelIdentity';

let mongo: MongoMemoryServer;
const NOW = 1_700_000_000_000;
const identities = () => mongoose.connection.db!.collection('channelidentities');
const channels = () => mongoose.connection.db!.collection('agentchannels');
const workspaces = () => mongoose.connection.db!.collection('slackworkspaces');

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

function makeLegacyRow(overrides: {
  tenantId?: string;
  channelId: string;
  channelRevision?: string;
  agentId?: string;
  teamId?: string;
  externalUserId?: string;
  linkId: string;
  revision?: string;
  ticketHash?: string;
  state?: 'pending' | 'accepted' | 'active' | 'revoked';
  userId?: string;
  expiresAtMs?: number;
  actorHandle?: string;
  accountLabel?: string;
}) {
  const tenantId = overrides.tenantId ?? 'tenant-a';
  return {
    tenantId,
    linkId: overrides.linkId,
    revision: overrides.revision ?? `rev-${overrides.linkId}`,
    state: overrides.state ?? 'active',
    ticketHash: overrides.ticketHash ?? `hash-${overrides.linkId}`,
    ticketExpiresAtMs: NOW + 60_000,
    expiresAtMs: overrides.expiresAtMs ?? NOW + 86_400_000,
    ...(overrides.userId !== undefined ? { userId: overrides.userId } : { userId: 'user-alice' }),
    ...(overrides.actorHandle ? { actorHandle: overrides.actorHandle } : {}),
    ...(overrides.accountLabel ? { accountLabel: overrides.accountLabel } : {}),
    identity: {
      tenantId,
      channelId: overrides.channelId,
      channelRevision: overrides.channelRevision ?? 'crev-1',
      teamId: overrides.teamId ?? 'T1',
      externalUserId: overrides.externalUserId ?? 'U1',
      agentId: overrides.agentId ?? 'agent-1',
    },
  };
}

it('previews absent collections without creating them', async () => {
  expect(
    await migrateSlackWorkspaceIdentities(mongoose.connection, { dryRun: true, now: NOW }),
  ).toEqual({
    workspaceIndex: false,
    groupsScanned: 0,
    migrated: 0,
    deduplicated: 0,
    revokedConflicts: 0,
    skippedInvalid: 0,
    skippedActiveRuns: 0,
    skippedPending: 0,
    alreadyWorkspace: 0,
  });
  expect(await mongoose.connection.db!.listCollections().toArray()).toEqual([]);
});

it('merges same-user per-channel links per workspace, preserves linkId/revision/max expiry, isolates tenants/teams/discord, and is idempotent', async () => {
  await workspaces().insertMany([
    { workspaceId: 'ws-a1', tenantId: 'tenant-a', teamId: 'T1', appId: 'A1', status: 'active' },
    { workspaceId: 'ws-a2', tenantId: 'tenant-a', teamId: 'T2', appId: 'A1', status: 'active' },
    { workspaceId: 'ws-b1', tenantId: 'tenant-b', teamId: 'T1', appId: 'A1', status: 'active' },
  ]);
  await channels().insertMany([
    {
      channelId: 'ch-1',
      tenantId: 'tenant-a',
      agentId: 'agent-1',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      workspaceId: 'ws-a1',
    },
    {
      channelId: 'ch-2',
      tenantId: 'tenant-a',
      agentId: 'agent-2',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      workspaceId: 'ws-a1',
    },
    {
      channelId: 'ch-other-app',
      tenantId: 'tenant-a',
      agentId: 'agent-3',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A2' },
    },
    {
      channelId: 'ch-t2',
      tenantId: 'tenant-a',
      agentId: 'agent-1',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      workspaceId: 'ws-a2',
    },
    {
      channelId: 'ch-b1',
      tenantId: 'tenant-b',
      agentId: 'agent-1',
      createdBy: 'admin-b',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      workspaceId: 'ws-b1',
    },
  ]);
  await identities().insertMany([
    makeLegacyRow({
      channelId: 'ch-1',
      linkId: 'link-shorter',
      expiresAtMs: NOW + 10_000,
      accountLabel: 'Alice',
    }),
    makeLegacyRow({
      channelId: 'ch-2',
      agentId: 'agent-2',
      linkId: 'link-longer',
      revision: 'rev-winner',
      expiresAtMs: NOW + 50_000,
      actorHandle: 'alice',
    }),
    makeLegacyRow({
      channelId: 'ch-other-app',
      agentId: 'agent-3',
      linkId: 'link-other-app',
      userId: 'user-other-app',
    }),
    makeLegacyRow({
      channelId: 'ch-t2',
      teamId: 'T2',
      linkId: 'link-team-2',
      userId: 'user-alice-t2',
    }),
    makeLegacyRow({
      tenantId: 'tenant-b',
      channelId: 'ch-b1',
      teamId: 'T1',
      linkId: 'link-tenant-b',
      userId: 'user-bob',
    }),
    // Unrelated Discord row must never be touched.
    {
      tenantId: 'tenant-a',
      linkId: 'discord-row',
      revision: 'drev',
      state: 'active',
      ticketHash: 'dhash',
      ticketExpiresAtMs: NOW + 60_000,
      expiresAtMs: NOW + 60_000,
      userId: 'user-discord',
      identity: {
        provider: 'discord',
        applicationId: '123',
        guildId: '456',
        tenantId: 'tenant-a',
        channelId: 'dch',
        channelRevision: 'd1',
        externalUserId: '789',
        agentId: 'agent-1',
      },
    },
  ]);

  const dry = await migrateSlackWorkspaceIdentities(mongoose.connection, {
    dryRun: true,
    now: NOW,
  });
  expect(dry).toEqual({
    workspaceIndex: false,
    groupsScanned: 4,
    migrated: 4,
    deduplicated: 1,
    revokedConflicts: 0,
    skippedInvalid: 0,
    skippedActiveRuns: 0,
    skippedPending: 0,
    alreadyWorkspace: 0,
  });
  expect(await identities().countDocuments({})).toBe(6);

  const ran = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(ran).toEqual({
    workspaceIndex: true,
    groupsScanned: 4,
    migrated: 4,
    deduplicated: 1,
    revokedConflicts: 0,
    skippedInvalid: 0,
    skippedActiveRuns: 0,
    skippedPending: 0,
    alreadyWorkspace: 0,
  });
  expect(await identities().indexExists(SLACK_WORKSPACE_IDENTITY_INDEX)).toBe(true);

  const migratedA1 = await identities().findOne({
    tenantId: 'tenant-a',
    'identity.teamId': 'T1',
    'identity.appId': 'A1',
    'identity.externalUserId': 'U1',
  });
  expect(migratedA1).toMatchObject({
    scope: 'workspace',
    linkId: 'link-longer',
    revision: 'rev-winner',
    userId: 'user-alice',
    originChannelId: 'ch-2',
    actorHandle: 'alice',
    accountLabel: 'Alice',
    expiresAtMs: NOW + 50_000,
    identity: { appId: 'A1', channelId: workspaceIdentityChannelId('T1', 'A1') },
  });
  expect(await identities().findOne({ linkId: 'link-other-app' })).toMatchObject({
    scope: 'workspace',
    userId: 'user-other-app',
    identity: { appId: 'A2', channelId: workspaceIdentityChannelId('T1', 'A2') },
  });
  expect(await identities().findOne({ linkId: 'link-shorter' })).toBeNull();
  expect(await identities().findOne({ linkId: 'link-team-2' })).toMatchObject({
    scope: 'workspace',
    userId: 'user-alice-t2',
    identity: { teamId: 'T2', appId: 'A1', channelId: workspaceIdentityChannelId('T2', 'A1') },
  });
  expect(await identities().findOne({ linkId: 'link-tenant-b' })).toMatchObject({
    scope: 'workspace',
    tenantId: 'tenant-b',
    userId: 'user-bob',
  });
  expect(await identities().findOne({ linkId: 'discord-row' })).not.toHaveProperty('scope');

  const rerun = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(rerun).toEqual({
    workspaceIndex: true,
    groupsScanned: 4,
    migrated: 0,
    deduplicated: 0,
    revokedConflicts: 0,
    skippedInvalid: 0,
    skippedActiveRuns: 0,
    skippedPending: 0,
    alreadyWorkspace: 4,
  });
});

it('fails closed on conflicting active LibreChat userIds by revoking all active/pending rows', async () => {
  await channels().insertMany([
    {
      channelId: 'ch-1',
      tenantId: 'tenant-a',
      agentId: 'agent-1',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
    {
      channelId: 'ch-2',
      tenantId: 'tenant-a',
      agentId: 'agent-2',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
  ]);
  await identities().insertMany([
    makeLegacyRow({ channelId: 'ch-1', linkId: 'link-a', userId: 'user-alice' }),
    makeLegacyRow({ channelId: 'ch-2', agentId: 'agent-2', linkId: 'link-b', userId: 'user-bob' }),
  ]);

  const ran = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(ran).toMatchObject({
    groupsScanned: 1,
    migrated: 0,
    revokedConflicts: 1,
  });
  const rows = await identities().find({ tenantId: 'tenant-a' }).toArray();
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.state === 'revoked' && row.scope === undefined)).toBe(true);
});

it('never resurrects links invalidated by mode/revision changes, deleted channels, or revoked workspace rows', async () => {
  await channels().insertOne({
    channelId: 'ch-rotated',
    tenantId: 'tenant-a',
    agentId: 'agent-1',
    createdBy: 'admin-a',
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'crev-NEW',
    slack: { teamId: 'T1', appId: 'A1' },
  });
  await channels().insertOne({
    channelId: 'ch-valid',
    tenantId: 'tenant-a',
    agentId: 'agent-1',
    createdBy: 'admin-a',
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'crev-1',
    slack: { teamId: 'T2', appId: 'A1' },
  });
  await identities().insertMany([
    makeLegacyRow({
      channelId: 'ch-rotated',
      channelRevision: 'crev-OLD',
      teamId: 'T1',
      linkId: 'link-stale-rev',
    }),
    makeLegacyRow({
      channelId: 'ch-deleted',
      teamId: 'T1',
      externalUserId: 'U2',
      linkId: 'link-deleted-chan',
    }),
    {
      ...makeLegacyRow({
        channelId: workspaceIdentityChannelId('T2', 'A1'),
        teamId: 'T2',
        linkId: 'link-ws-revoked',
        state: 'revoked',
      }),
      identity: {
        ...makeLegacyRow({
          channelId: workspaceIdentityChannelId('T2', 'A1'),
          teamId: 'T2',
          linkId: 'link-ws-revoked',
          state: 'revoked',
        }).identity,
        appId: 'A1',
      },
      scope: 'workspace',
      originChannelId: 'ch-valid',
    },
    makeLegacyRow({
      channelId: 'ch-valid',
      teamId: 'T2',
      linkId: 'link-legacy-after-revoke',
    }),
  ]);

  const ran = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(ran).toMatchObject({
    groupsScanned: 2,
    migrated: 0,
    revokedConflicts: 0,
    skippedInvalid: 3,
  });
  expect(await identities().findOne({ linkId: 'link-stale-rev' })).not.toHaveProperty('scope');
  expect(await identities().findOne({ linkId: 'link-ws-revoked' })).toMatchObject({
    state: 'revoked',
    scope: 'workspace',
  });
});

it('ignores obsolete-revision legacy rows for another user instead of revoking a valid link as a conflict', async () => {
  await channels().insertMany([
    {
      channelId: 'ch-rotated',
      tenantId: 'tenant-a',
      agentId: 'agent-1',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-NEW',
      slack: { teamId: 'T1', appId: 'A1' },
    },
    {
      channelId: 'ch-live',
      tenantId: 'tenant-a',
      agentId: 'agent-2',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
  ]);
  await identities().insertMany([
    makeLegacyRow({
      channelId: 'ch-rotated',
      channelRevision: 'crev-OLD',
      linkId: 'link-obsolete-other-user',
      userId: 'user-bob',
    }),
    makeLegacyRow({
      channelId: 'ch-live',
      agentId: 'agent-2',
      linkId: 'link-valid-alice',
      userId: 'user-alice',
    }),
  ]);

  const ran = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(ran).toMatchObject({
    groupsScanned: 1,
    migrated: 1,
    revokedConflicts: 0,
  });
  expect(await identities().findOne({ linkId: 'link-valid-alice' })).toMatchObject({
    state: 'active',
    scope: 'workspace',
    userId: 'user-alice',
    identity: { appId: 'A1', channelId: workspaceIdentityChannelId('T1', 'A1') },
  });
});

it('defers migrating a multi-channel group while a non-winning legacy link backs an active run', async () => {
  await channels().insertMany([
    {
      channelId: 'ch-1',
      tenantId: 'tenant-a',
      agentId: 'agent-1',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
    {
      channelId: 'ch-2',
      tenantId: 'tenant-a',
      agentId: 'agent-2',
      createdBy: 'admin-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
  ]);
  await identities().insertMany([
    makeLegacyRow({
      channelId: 'ch-1',
      linkId: 'link-busy',
      expiresAtMs: NOW + 10_000,
    }),
    makeLegacyRow({
      channelId: 'ch-2',
      agentId: 'agent-2',
      linkId: 'link-winner',
      expiresAtMs: NOW + 50_000,
    }),
  ]);
  await mongoose.connection.db!.collection('channelruns').insertOne({
    tenantId: 'tenant-a',
    runId: 'run-1',
    state: 'executing',
    principal: { userId: 'user-alice', linkId: 'link-busy', linkRevision: 'rev-link-busy' },
  });

  const deferred = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(deferred).toMatchObject({
    groupsScanned: 1,
    migrated: 0,
    skippedActiveRuns: 1,
  });
  expect(await identities().findOne({ linkId: 'link-busy' })).not.toBeNull();
  expect(await identities().findOne({ linkId: 'link-winner' })).not.toHaveProperty('scope');

  await mongoose.connection
    .db!.collection('channelruns')
    .updateOne({ runId: 'run-1' }, { $set: { state: 'delivered' } });
  const promoted = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(promoted).toMatchObject({
    groupsScanned: 1,
    migrated: 1,
    deduplicated: 1,
    skippedActiveRuns: 0,
  });
});

it('preserves busy legacy links while deduplicating idle ones alongside an existing workspace row', async () => {
  await channels().insertMany([
    {
      channelId: 'ch-1',
      tenantId: 'tenant-a',
      agentId: 'agent-1',
      createdBy: 'owner-1',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
    {
      channelId: 'ch-2',
      tenantId: 'tenant-a',
      agentId: 'agent-2',
      createdBy: 'owner-1',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
  ]);
  await identities().insertMany([
    {
      tenantId: 'tenant-a',
      linkId: 'link-ws',
      revision: 'rev-ws',
      scope: 'workspace',
      originChannelId: 'ch-1',
      state: 'active',
      ticketHash: 'hash-ws',
      ticketExpiresAtMs: NOW + 60_000,
      expiresAtMs: NOW + 30_000,
      userId: 'user-alice',
      identity: {
        tenantId: 'tenant-a',
        channelId: workspaceIdentityChannelId('T1', 'A1'),
        channelRevision: 'crev-1',
        teamId: 'T1',
        appId: 'A1',
        externalUserId: 'U1',
        agentId: 'agent-1',
      },
    },
    makeLegacyRow({
      channelId: 'ch-1',
      linkId: 'link-busy',
      expiresAtMs: NOW + 20_000,
    }),
    makeLegacyRow({
      channelId: 'ch-2',
      agentId: 'agent-2',
      linkId: 'link-idle',
      expiresAtMs: NOW + 90_000,
    }),
  ]);
  await mongoose.connection.db!.collection('channelruns').insertOne({
    tenantId: 'tenant-a',
    runId: 'run-busy',
    state: 'delivering',
    principal: { userId: 'user-alice', linkId: 'link-busy', linkRevision: 'rev-link-busy' },
  });

  const result = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(result).toMatchObject({
    groupsScanned: 1,
    alreadyWorkspace: 1,
    deduplicated: 1,
    skippedActiveRuns: 1,
  });
  expect(await identities().findOne({ linkId: 'link-busy' })).not.toBeNull();
  expect(await identities().findOne({ linkId: 'link-idle' })).toBeNull();
  expect((await identities().findOne({ linkId: 'link-ws' }))?.expiresAtMs).toBe(NOW + 90_000);
});

it('defers both promotion and existing-workspace cleanup while an unexpired accepted legacy attempt exists', async () => {
  await channels().insertMany([
    {
      channelId: 'ch-1',
      tenantId: 'tenant-a',
      agentId: 'agent-1',
      createdBy: 'owner-1',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
    {
      channelId: 'ch-2',
      tenantId: 'tenant-a',
      agentId: 'agent-2',
      createdBy: 'owner-1',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'crev-1',
      slack: { teamId: 'T1', appId: 'A1' },
    },
  ]);

  // Promote-winner path: active legacy link + unexpired accepted attempt on another channel.
  await identities().insertMany([
    makeLegacyRow({
      channelId: 'ch-1',
      linkId: 'link-active',
      expiresAtMs: NOW + 50_000,
    }),
    makeLegacyRow({
      channelId: 'ch-2',
      agentId: 'agent-2',
      linkId: 'link-accepted',
      state: 'accepted',
      expiresAtMs: NOW + 60_000,
    }),
  ]);

  const deferredPromote = await migrateSlackWorkspaceIdentities(mongoose.connection, { now: NOW });
  expect(deferredPromote).toMatchObject({
    groupsScanned: 1,
    migrated: 0,
    deduplicated: 0,
    skippedPending: 1,
  });
  expect(await identities().findOne({ linkId: 'link-accepted' })).not.toBeNull();
  expect(await identities().findOne({ linkId: 'link-active' })).not.toHaveProperty('scope');

  // Existing-workspace path: active workspace link + unexpired accepted legacy attempt.
  await identities().deleteMany({});
  await identities().insertMany([
    {
      tenantId: 'tenant-a',
      linkId: 'link-ws',
      revision: 'rev-ws',
      scope: 'workspace',
      originChannelId: 'ch-1',
      state: 'active',
      ticketHash: 'hash-ws',
      ticketExpiresAtMs: NOW + 60_000,
      expiresAtMs: NOW + 80_000,
      userId: 'user-alice',
      identity: {
        tenantId: 'tenant-a',
        channelId: workspaceIdentityChannelId('T1', 'A1'),
        channelRevision: 'crev-1',
        teamId: 'T1',
        appId: 'A1',
        externalUserId: 'U1',
        agentId: 'agent-1',
      },
    },
    makeLegacyRow({
      channelId: 'ch-2',
      agentId: 'agent-2',
      linkId: 'link-accepted-2',
      state: 'accepted',
      expiresAtMs: NOW + 60_000,
    }),
  ]);

  const deferredWorkspace = await migrateSlackWorkspaceIdentities(mongoose.connection, {
    now: NOW,
  });
  expect(deferredWorkspace).toMatchObject({
    groupsScanned: 1,
    alreadyWorkspace: 0,
    deduplicated: 0,
    skippedPending: 1,
  });
  expect(await identities().findOne({ linkId: 'link-accepted-2' })).not.toBeNull();

  // Once the accepted attempt's ticket expires, cleanup removes it normally.
  const cleanedAfterExpiry = await migrateSlackWorkspaceIdentities(mongoose.connection, {
    now: NOW + 61_000,
  });
  expect(cleanedAfterExpiry).toMatchObject({
    groupsScanned: 1,
    alreadyWorkspace: 1,
    deduplicated: 1,
    skippedPending: 0,
  });
  expect(await identities().findOne({ linkId: 'link-accepted-2' })).toBeNull();
});
