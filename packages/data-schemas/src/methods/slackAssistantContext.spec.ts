import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  SLACK_ASSISTANT_CONTEXT_TTL_MS,
  createSlackAssistantContextStorage,
} from './slackAssistantContext';
import { createChannelRunModel, createChannelLaneModel } from '~/models/channelRun';
import { createSlackAssistantContextModel } from '~/models/slackAssistantContext';
import { createSlackUserPreferenceModel } from '~/models/slackUserPreference';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { eraseChannelPersistenceForUser } from './channelErasure';
import { createResponseScopeModel } from '~/models/responseScope';
import { createStoredResponseModel } from '~/models/response';
import { createAgentChannelModel } from '~/models/channel';
import { createAclEntryModel } from '~/models/aclEntry';
import { tenantStorage } from '~/config/tenantContext';
import { closeResponseScopes } from './responseScope';
import { retireAgentChannel } from './channelScope';

describe('Slack assistant thread context storage', () => {
  const db = new mongoose.Mongoose();
  /** Every model whose indexes the methods below wait for. */
  const models = [
    createSlackAssistantContextModel(db),
    createAgentChannelModel(db),
    createSlackUserPreferenceModel(db),
    createSlackWorkspaceModel(db),
    createChannelIdentityModel(db),
    createChannelRunModel(db),
    createChannelLaneModel(db),
    createResponseScopeModel(db),
    createStoredResponseModel(db),
    createAclEntryModel(db),
  ];
  let mongo: MongoMemoryServer;
  const baseKey = {
    tenantId: 'org-a',
    channelId: 'chan-1',
    teamId: 'T1',
    externalUserId: 'U1',
    externalThreadKey: 'D1:1792999999.000100',
  };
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

  it('creates its indexes before the first write', async () => {
    const model = createSlackAssistantContextModel(db);
    /** Without the indexes from `beforeAll`, and with a store that has not looked for them yet. */
    await model.collection.drop();
    await scoped('org-a', () =>
      createSlackAssistantContextStorage(db).upsert({
        ...baseKey,
        userId: 'user-1',
        viewedChannelId: 'C100',
        viewedTeamId: 'T1',
        eventAtUs: 1000,
        now: Date.UTC(2026, 0, 1, 12, 0, 0),
      }),
    );

    const built = (await model.listIndexes()).map((index) => index.key);
    expect(built).toEqual(expect.arrayContaining(model.schema.indexes().map(([key]) => key)));
  });

  it('stores, updates, clears, orders by eventAtUs, and expires viewed channel context', async () => {
    const store = createSlackAssistantContextStorage(db);
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);

    await scoped('org-a', async () => {
      expect(
        await store.upsert({
          ...baseKey,
          userId: 'user-1',
          viewedChannelId: 'C100',
          viewedTeamId: 'T1',
          eventAtUs: 1000,
          now: t0,
        }),
      ).toBe('stored');

      expect(await store.read(baseKey, t0)).toMatchObject({
        userId: 'user-1',
        viewedChannelId: 'C100',
        viewedTeamId: 'T1',
        eventAtUs: 1000,
      });

      // Newer context_changed updates the viewed channel.
      expect(
        await store.upsert({
          ...baseKey,
          userId: 'user-1',
          viewedChannelId: 'C200',
          viewedTeamId: 'T1',
          eventAtUs: 2000,
          now: t0 + 1000,
        }),
      ).toBe('stored');
      expect((await store.read(baseKey, t0 + 1000))?.viewedChannelId).toBe('C200');

      // Out-of-order retry with an older eventAtUs does not overwrite newer context.
      expect(
        await store.upsert({
          ...baseKey,
          userId: 'user-1',
          viewedChannelId: 'C100',
          viewedTeamId: 'T1',
          eventAtUs: 1000,
          now: t0 + 2000,
        }),
      ).toBe('stale');
      expect((await store.read(baseKey, t0 + 2000))?.viewedChannelId).toBe('C200');

      // Navigating away clears viewedChannelId and viewedTeamId.
      expect(
        await store.upsert({
          ...baseKey,
          userId: 'user-1',
          eventAtUs: 3000,
          now: t0 + 3000,
        }),
      ).toBe('stored');
      const cleared = await store.read(baseKey, t0 + 3000);
      expect(cleared?.viewedChannelId).toBeUndefined();
      expect(cleared?.viewedTeamId).toBeUndefined();

      // Expired rows are invisible to readers even before MongoDB's background TTL sweep runs.
      expect(await store.read(baseKey, t0 + 3000 + SLACK_ASSISTANT_CONTEXT_TTL_MS)).toBeNull();
    });
  });

  it('removes context on channel retirement and user erasure and refuses closed scopes', async () => {
    const store = createSlackAssistantContextStorage(db);
    const channels = createAgentChannelModel(db);
    const contexts = createSlackAssistantContextModel(db);
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);

    await scoped('org-a', async () => {
      await channels.create({
        tenantId: 'org-a',
        channelId: 'chan-1',
        agentId: 'agent-1',
        createdBy: '000000000000000000000001',
        type: 'slack',
        status: 'active',
        revision: 'rev-1',
        credentialMode: 'per_user',
        slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
      });
      expect(
        await store.upsert({
          ...baseKey,
          userId: '000000000000000000000002',
          viewedChannelId: 'C100',
          now,
        }),
      ).toBe('stored');

      await retireAgentChannel(db, {
        tenantId: 'org-a',
        channelId: 'chan-1',
        createdBy: '000000000000000000000001',
      });
      expect(await contexts.countDocuments({ tenantId: 'org-a', channelId: 'chan-1' })).toBe(0);
      expect(
        await store.upsert({
          ...baseKey,
          userId: '000000000000000000000002',
          viewedChannelId: 'C100',
          now: now + 1000,
        }),
      ).toBe('closed');

      const otherKey = { ...baseKey, channelId: 'chan-2' };
      expect(
        await store.upsert({
          ...otherKey,
          userId: '000000000000000000000002',
          viewedChannelId: 'C200',
          now: now + 2000,
        }),
      ).toBe('stored');

      await closeResponseScopes(db, {
        tenantId: 'org-a',
        userId: '000000000000000000000002',
      });
      await eraseChannelPersistenceForUser(db, {
        tenantId: 'org-a',
        userId: '000000000000000000000002',
      });
      expect(await contexts.countDocuments({ tenantId: 'org-a' })).toBe(0);
      expect(
        await store.upsert({
          ...otherKey,
          userId: '000000000000000000000002',
          viewedChannelId: 'C200',
          now: now + 3000,
        }),
      ).toBe('closed');
    });
  });
});
