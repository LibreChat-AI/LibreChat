import mongoose from 'mongoose';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { createChannelIdentityStorage } from './channelIdentity';
import { tenantStorage } from '~/config/tenantContext';
import { createAgentChannelMethods } from './channel';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('channel provider lookup on %s', (topology) => {
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet;

  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    db.set('strictQuery', true);
    await db.connect(server.getUri(), { autoIndex: false });
    createModels(db);
  }, 60000);

  afterAll(async () => {
    await db.disconnect();
    await server?.stop();
  });

  it('resolves Slack workspace metadata only for Slack bindings', async () => {
    const tenantId = 'org';
    const workspaceId = 'workspace';
    await createSlackWorkspaceModel(db).collection.insertOne({
      tenantId,
      workspaceId,
      status: 'active',
      teamId: 'T1',
      appId: 'A1',
      botUserId: 'B1',
    });
    const binding = { tenantId, workspaceId, status: 'active', credentialMode: 'per_user' };
    await db.models.AgentChannel.collection.insertMany([
      { ...binding, channelId: 'slack', type: 'slack' },
      { ...binding, channelId: 'discord', type: 'discord' },
      { ...binding, channelId: 'missing' },
    ]);
    const channels = createAgentChannelMethods(db);
    await tenantStorage.run({ tenantId }, async () => {
      await expect(channels.getAgentChannelMetadata('slack')).resolves.toMatchObject({
        status: 'active',
        slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
      });
      for (const id of ['discord', 'missing']) {
        await expect(channels.getAgentChannelMetadata(id)).resolves.toMatchObject({
          status: 'disabled',
        });
        await expect(channels.getActiveAgentChannel(id)).resolves.toBeNull();
      }
    });
  });
  it('keeps restored provider consent out of Slack ticket, actor and account lookups', async () => {
    const tenantId = 'org';
    const identity = {
      tenantId,
      channelId: 'bound',
      channelRevision: 'one',
      agentId: 'agent',
      teamId: 'T1',
      externalUserId: 'U1',
    };
    const storage = createChannelIdentityStorage(db);
    const rows = db.models.ChannelIdentity.collection;
    await rows.insertOne({
      tenantId,
      identity: { ...identity, provider: 'discord' },
      linkId: 'restored',
      userId: 'owner',
      ticketHash: 'ticket',
    });
    await tenantStorage.run({ tenantId }, async () => {
      await expect(storage.readChannelIdentity(identity)).resolves.toBeNull();
      await expect(storage.readChannelLink(tenantId, 'restored')).resolves.toBeNull();
      await expect(storage.readChannelTicket(tenantId, 'ticket')).resolves.toBeNull();
      await expect(storage.listChannelLinks(tenantId, 'owner')).resolves.toEqual([]);
      await rows.updateOne({ linkId: 'restored' }, { $unset: { 'identity.provider': '' } });
      await expect(storage.readChannelIdentity(identity)).resolves.toMatchObject({
        linkId: 'restored',
      });
    });
  });
});
