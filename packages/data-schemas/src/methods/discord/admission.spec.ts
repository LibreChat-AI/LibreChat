import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { ApplicationRecord } from '~/models/discord/application';
import type { GuildRecord } from '~/models/discord/guild';
import { createApplicationModel } from '~/models/discord/application';
import { createDiscordApplicationStorage } from './application';
import { createDiscordAdmissionLookup } from './admission';
import { createGuildModel } from '~/models/discord/guild';
import { createDiscordBindingStorage } from './binding';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordGuildStorage } from './guild';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('Discord admission lookup on %s', (topology) => {
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet;
  const tenantId = 'tenant';
  const tenant = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId }, fn);
  let apps: ReturnType<typeof createDiscordApplicationStorage>;
  let guilds: ReturnType<typeof createDiscordGuildStorage>;
  let bindings: ReturnType<typeof createDiscordBindingStorage>;
  let admission: ReturnType<typeof createDiscordAdmissionLookup>;
  let owner: string;
  let installer: string;
  let revision: string;
  let applicationId: string;
  const publicKey = 'ab'.repeat(32);

  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    db.set('strictQuery', true);
    await db.connect(server.getUri(), { autoIndex: false });
    createModels(db);
    apps = createDiscordApplicationStorage(db);
    guilds = createDiscordGuildStorage(db);
    bindings = createDiscordBindingStorage(db);
    admission = createDiscordAdmissionLookup(db);
  }, 60000);

  beforeEach(() =>
    tenant(async () => {
      const users = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
      await db.models.User.collection.insertMany(users.map((_id) => ({ _id, tenantId })));
      [owner, installer] = users.map(String);
      revision = randomUUID();
      applicationId = String(BigInt('0x' + owner.slice(-12)));
      const configured = await apps.configure({
        applicationId,
        actorId: owner,
        operationId: revision,
        claimTtlMs: 60000,
        credentials: {
          botUserId: '22',
          publicKey,
          encryptedBotToken: 'encrypted-bot',
          encryptedClientSecret: 'encrypted-client',
        },
      });
      if (!configured.ok) throw new Error('Failed to seed Discord application');
    }),
  );

  afterAll(async () => {
    await db.disconnect();
    await server?.stop();
  });

  it('admits legacy registry-only applications without stored generation while keeping exact guild generation checks', () =>
    tenant(async () => {
      await db.connection
        .collection<ApplicationRecord>(createApplicationModel(db).collection.name)
        .updateOne(
          { _id: applicationId, tenantId },
          { $unset: { generation: '', credentialEpoch: '' } },
        );
      const installed = await guilds.connect({
        applicationId,
        applicationRevision: revision,
        guildId: '33',
        name: 'Guild',
        actorId: installer,
        operationId: randomUUID(),
        claimTtlMs: 60000,
      });
      if (!installed.ok) throw new Error(installed.code);
      const app = await apps.read(applicationId);
      expect(app?.generation).toBe(revision);
      const authority = {
        tenantId,
        publicKey,
        revision: app!.revision,
        generation: app!.generation,
      };

      await expect(
        admission(authority, { applicationId, guildId: '33', channelId: '55' }),
      ).resolves.toMatchObject({
        installationId: installed.guild.installationId,
        installationRevision: installed.guild.revision,
        bindingRevision: null,
      });

      const bound = await bindings.assign({
        applicationId,
        installationId: installed.guild.installationId,
        applicationRevision: revision,
        installationRevision: installed.guild.revision,
        guildId: '33',
        externalChannelId: '55',
        operationId: randomUUID(),
        agentId: 'agent-1',
        actorId: installer,
      });
      if (!bound.ok) throw new Error(bound.code);

      await expect(
        admission(authority, { applicationId, guildId: '33', channelId: '55' }),
      ).resolves.toMatchObject({
        installationId: installed.guild.installationId,
        installationRevision: installed.guild.revision,
        bindingRevision: bound.revision,
      });

      // Exact generation matching must still apply to guild records.
      await db.connection
        .collection<GuildRecord>(createGuildModel(db).collection.name)
        .updateOne(
          { _id: installed.guild.installationId, tenantId },
          { $unset: { generation: '' } },
        );

      await expect(
        admission(authority, { applicationId, guildId: '33', channelId: '55' }),
      ).resolves.toBeNull();
    }));
});
