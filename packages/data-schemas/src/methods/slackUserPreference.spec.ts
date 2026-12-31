import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createSlackInstallGenerationModel,
  createSlackWorkspaceModel,
  createSlackInstallModel,
  createSlackSetupModel,
} from '~/models/slackWorkspace';
import { createChannelRunModel, createChannelLaneModel } from '~/models/channelRun';
import { createSlackUserPreferenceModel } from '~/models/slackUserPreference';
import { createSlackUserPreferenceStorage } from './slackUserPreference';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { eraseChannelPersistenceForUser } from './channelErasure';
import { createResponseScopeModel } from '~/models/responseScope';
import { createSlackWorkspaceStorage } from './slackWorkspace';
import { createStoredResponseModel } from '~/models/response';
import { createAgentChannelModel } from '~/models/channel';
import { createAclEntryModel } from '~/models/aclEntry';
import { tenantStorage } from '~/config/tenantContext';
import { closeResponseScopes } from './responseScope';
import { createSlackHomeStorage } from './slackHome';
import { retireAgentChannel } from './channelScope';

describe('Slack user preference and App Home storage', () => {
  const db = new mongoose.Mongoose();
  /** Every model whose indexes the methods below wait for. */
  const models = [
    createSlackUserPreferenceModel(db),
    createAgentChannelModel(db),
    createSlackWorkspaceModel(db),
    createSlackInstallModel(db),
    createSlackInstallGenerationModel(db),
    createSlackSetupModel(db),
    createAclEntryModel(db),
    createChannelIdentityModel(db),
    createChannelRunModel(db),
    createChannelLaneModel(db),
    createResponseScopeModel(db),
    createStoredResponseModel(db),
  ];
  let mongo: MongoMemoryServer;
  const scoped = <T>(tenantId: string | undefined, task: () => Promise<T>) =>
    tenantStorage.run({ tenantId }, task);

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await db.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    /** Built once, so that no first write of a test waits for them. */
    await Promise.all(models.map((model) => model.createIndexes()));
  });

  afterAll(async () => {
    await db.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all(models.map((model) => model.collection.deleteMany({})));
  });

  it('stores, updates, clears, and cleans up preferences on channel retirement, user erasure, and workspace disconnect', async () => {
    const prefs = createSlackUserPreferenceStorage(db);
    const workspaces = createSlackWorkspaceStorage(db);
    const workspaceModel = createSlackWorkspaceModel(db);
    const channelModel = createAgentChannelModel(db);
    const prefModel = createSlackUserPreferenceModel(db);

    const ownerId = '000000000000000000000001';
    const user1 = '000000000000000000000002';
    const user2 = '000000000000000000000003';

    await scoped('org-a', async () => {
      await workspaceModel.create({
        tenantId: 'org-a',
        workspaceId: 'ws-1',
        appId: 'A1',
        teamId: 'T1',
        teamName: 'Acme',
        botUserId: 'UBOT',
        status: 'active',
        revision: 'r1',
        scopes: ['chat:write'],
        encryptedBotToken: 'enc:tok',
        installOrder: 1,
      });
      await channelModel.create({
        channelId: 'ch-1',
        tenantId: 'org-a',
        agentId: 'agent-1',
        createdBy: ownerId,
        type: 'slack',
        status: 'active',
        credentialMode: 'per_user',
        revision: 'rev-1',
        workspaceId: 'ws-1',
        slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT' },
      });

      const key = { tenantId: 'org-a', workspaceId: 'ws-1', externalUserId: 'U1' };
      expect(await prefs.set({ ...key, userId: user1, channelId: 'ch-1', now: 1000 })).toBe(
        'stored',
      );
      expect(await prefs.read(key)).toMatchObject({
        userId: user1,
        channelId: 'ch-1',
        updatedAtMs: 1000,
      });

      // Channel retirement deletes preferences referencing that channel and blocks re-writes.
      await retireAgentChannel(db, { tenantId: 'org-a', channelId: 'ch-1', createdBy: ownerId });
      expect(await prefs.read(key)).toBeNull();
      expect(await prefs.set({ ...key, userId: user1, channelId: 'ch-1', now: 2000 })).toBe(
        'closed',
      );

      // Storing on a second active channel succeeds; user erasure deletes it and blocks re-writes.
      await channelModel.create({
        channelId: 'ch-2',
        tenantId: 'org-a',
        agentId: 'agent-2',
        createdBy: ownerId,
        type: 'slack',
        status: 'active',
        credentialMode: 'per_user',
        revision: 'rev-2',
        workspaceId: 'ws-1',
        slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT' },
      });
      expect(await prefs.set({ ...key, userId: user1, channelId: 'ch-2', now: 3000 })).toBe(
        'stored',
      );
      expect(
        await prefs.set({
          tenantId: 'org-a',
          workspaceId: 'ws-1',
          externalUserId: 'U2',
          userId: user2,
          channelId: 'ch-2',
          now: 3000,
        }),
      ).toBe('stored');

      await closeResponseScopes(db, { userId: user1, tenantId: 'org-a' });
      await eraseChannelPersistenceForUser(db, { userId: user1, tenantId: 'org-a' });
      expect(await prefs.read(key)).toBeNull();
      expect(await prefs.set({ ...key, userId: user1, channelId: 'ch-2', now: 4000 })).toBe(
        'closed',
      );

      // Disconnecting the workspace removes remaining workspace preferences.
      expect(await workspaces.disconnect('ws-1', 'r1')).toBe(true);
      expect(await prefModel.countDocuments({ tenantId: 'org-a', workspaceId: 'ws-1' })).toBe(0);
    });
  });

  it('lists active workspace channels, actor identities, and user-isolated deduplicated recent threads', async () => {
    const home = createSlackHomeStorage(db);
    const channelModel = createAgentChannelModel(db);
    const identityModel = createChannelIdentityModel(db);
    const runModel = createChannelRunModel(db);
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);

    await scoped('org-a', async () => {
      await channelModel.create([
        {
          channelId: 'ch-active',
          tenantId: 'org-a',
          agentId: 'agent-1',
          createdBy: 'admin-1',
          type: 'slack',
          status: 'active',
          credentialMode: 'per_user',
          revision: 'r1',
          workspaceId: 'ws-1',
          slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT' },
        },
        {
          channelId: 'ch-disabled',
          tenantId: 'org-a',
          agentId: 'agent-2',
          createdBy: 'admin-1',
          type: 'slack',
          status: 'disabled',
          credentialMode: 'per_user',
          revision: 'r1',
          workspaceId: 'ws-1',
        },
      ]);

      await identityModel.create([
        {
          tenantId: 'org-a',
          linkId: 'link-active',
          revision: 'lr-1',
          state: 'active',
          ticketHash: 'hash-1',
          ticketExpiresAtMs: now + 60_000,
          expiresAtMs: now + 60_000,
          userId: 'user-1',
          accountLabel: 'Alice',
          identity: {
            tenantId: 'org-a',
            channelId: 'ch-active',
            channelRevision: 'r1',
            teamId: 'T1',
            externalUserId: 'U1',
            agentId: 'agent-1',
          },
        },
        {
          tenantId: 'org-a',
          linkId: 'link-expired',
          revision: 'lr-2',
          state: 'active',
          ticketHash: 'hash-2',
          ticketExpiresAtMs: now - 1000,
          expiresAtMs: now - 1000,
          userId: 'user-1',
          identity: {
            tenantId: 'org-a',
            channelId: 'ch-disabled',
            channelRevision: 'r1',
            teamId: 'T1',
            externalUserId: 'U1',
            agentId: 'agent-2',
          },
        },
      ]);

      const makeRun = (
        runId: string,
        userId: string,
        threadKey: string,
        receivedAt: number,
        seq: number,
      ) => ({
        tenantId: 'org-a',
        channelId: 'ch-active',
        agentId: 'agent-1',
        workspaceId: 'ws-1',
        laneId: `${userId}:${threadKey}`,
        runId,
        state: 'delivered' as const,
        admission: {
          eventId: `ev-${runId}`,
          externalChannelId: 'D1',
          externalThreadKey: threadKey,
          externalMessageKey: `${threadKey}:${seq}`,
          actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
          input: 'hi',
        },
        principal: { userId, channelRevision: 'r1' },
        payloadHash: `p-${runId}`,
        sequence: seq,
        receivedAt,
        execution: {
          requestId: `req-${runId}`,
          conversationId: `conv-${threadKey}`,
          parentMessageId: '0000',
        },
      });

      await runModel.create([
        makeRun('run-1', 'user-1', 'D1:100.001', 1000, 1),
        makeRun('run-2', 'user-1', 'D1:100.001', 2000, 2),
        ...Array.from({ length: 35 }, (_, i) =>
          makeRun(`run-busy-${i + 1}`, 'user-1', 'D1:200.001', 3000 + i, i + 1),
        ),
        makeRun('run-other', 'user-2', 'D2:999.001', 4000, 1),
      ]);

      const activeChannels = await home.listWorkspaceActiveChannels('org-a', 'ws-1');
      expect(activeChannels.map((c) => c.channelId)).toEqual(['ch-active']);

      const activeIdentities = await home.listActorActiveIdentities('org-a', 'T1', 'U1', now);
      expect(activeIdentities.map((i) => i.linkId)).toEqual(['link-active']);

      const threads = await home.listRecentUserThreads({
        tenantId: 'org-a',
        userId: 'user-1',
        workspaceId: 'ws-1',
        limit: 5,
      });
      expect(threads.map((t) => ({ runId: t.runId, key: t.externalThreadKey }))).toEqual([
        { runId: 'run-busy-35', key: 'D1:200.001' },
        { runId: 'run-2', key: 'D1:100.001' },
      ]);
    });
  });
});
