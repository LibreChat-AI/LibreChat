import mongoose from 'mongoose';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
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
});
