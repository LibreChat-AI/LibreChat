import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { ApplicationRecord } from '~/models/discord/application';
import { createApplicationModel } from '~/models/discord/application';
import { eraseChannelPersistenceForUser } from '../channelErasure';
import { createDiscordApplicationStorage } from './application';
import { createGuildModel } from '~/models/discord/guild';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordGuildStorage } from './guild';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('Discord guild grants on %s', (topology) => {
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet;
  const tenantId = 'tenant';
  const tenant = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId }, fn);
  let apps: ReturnType<typeof createDiscordApplicationStorage>;
  let grants: ReturnType<typeof createDiscordGuildStorage>;
  let owner: string;
  let installer: string;
  let revision: string;
  let applicationId: string;
  const credentials = {
    botUserId: '22',
    publicKey: 'ab'.repeat(32),
    encryptedBotToken: 'encrypted-bot',
    encryptedClientSecret: 'encrypted-client',
  };
  const command = () => ({
    applicationId,
    applicationRevision: revision,
    guildId: '33',
    name: 'Guild',
    actorId: installer,
    operationId: randomUUID(),
    claimTtlMs: 60000,
  });
  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    db.set('strictQuery', true);
    await db.connect(server.getUri(), { autoIndex: false });
    createModels(db);
    apps = createDiscordApplicationStorage(db);
    grants = createDiscordGuildStorage(db);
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
        credentials,
      });
      if (!configured.ok) throw new Error('Failed to seed Discord application');
    }),
  );
  afterAll(async () => {
    await db.disconnect();
    await server?.stop();
  });

  it('admits applications from the registry before guild metadata existed', () =>
    tenant(async () => {
      await db.connection
        .collection<ApplicationRecord>(createApplicationModel(db).collection.name)
        .updateOne(
          { _id: applicationId, tenantId },
          { $unset: { generation: '', credentialEpoch: '' } },
        );
      await expect(grants.connect(command())).resolves.toMatchObject({ ok: true });
      const rotated = await apps.configure({
        applicationId,
        actorId: owner,
        expectedRevision: revision,
        operationId: randomUUID(),
        credentials,
        claimTtlMs: 60000,
      });
      expect(rotated).toMatchObject({
        ok: true,
        application: { generation: revision, credentialEpoch: 1 },
      });
      await expect(grants.read(applicationId, '33')).resolves.toMatchObject({ state: 'active' });
    }));

  it('fences reconnect, disconnect, concurrent callbacks and retries', () =>
    tenant(async () => {
      const a = command();
      const b = command();
      const writes = await Promise.all([grants.connect(a), grants.connect(b)]);
      expect(writes.filter((w) => w.ok)).toHaveLength(1);
      const winner = writes[0].ok ? a : b;
      const published = await grants.connect(winner);
      expect(published).toMatchObject({
        ok: true,
        guild: { revision: winner.operationId, state: 'active' },
      });
      const revoke = randomUUID();
      await expect(
        grants.disconnect(applicationId, '33', winner.operationId, revoke),
      ).resolves.toMatchObject({ ok: true, guild: { state: 'disconnected' } });
      await expect(grants.connect({ ...winner, operationId: revoke })).resolves.toEqual({
        ok: false,
        code: 'installation_changed',
      });
      await expect(grants.connect(winner)).resolves.toEqual({
        ok: false,
        code: 'installation_changed',
      });
      await expect(
        grants.connect({ ...command(), expectedRevision: revoke }),
      ).resolves.toMatchObject({ ok: true, guild: { state: 'active' } });
      await expect(
        grants.disconnect(applicationId, '33', winner.operationId, revoke),
      ).resolves.toEqual({ ok: false, code: 'installation_changed' });
    }));

  it('recovers an expired reservation before MongoDB removes it', () =>
    tenant(async () => {
      const first = command();
      await createGuildModel(db).create({
        _id: first.operationId,
        tenantId,
        applicationId,
        generation: revision,
        credentialEpoch: 0,
        applicationOwner: owner,
        createdBy: installer,
        guildId: first.guildId,
        revision: first.operationId,
        state: 'pending',
        pendingUntil: new Date(0),
      });
      const next = command();
      await expect(grants.connect(next)).resolves.toMatchObject({
        ok: true,
        guild: { revision: next.operationId },
      });
      await expect(grants.connect(first)).resolves.toEqual({
        ok: false,
        code: 'installation_changed',
      });
    }));

  it.each(['first install', 'reconnect'])(
    'cancels a paused %s publication when credentials rotate',
    (kind) =>
      tenant(async () => {
        const first = command();
        let expectedRevision: string | undefined;
        if (kind === 'reconnect') {
          const created = await grants.connect(first);
          if (!created.ok) throw Error(created.code);
          expectedRevision = randomUUID();
          const removed = await grants.disconnect(
            applicationId,
            first.guildId,
            first.operationId,
            expectedRevision,
          );
          if (!removed.ok) throw Error(removed.code);
        }
        const guilds = createGuildModel(db);
        const publish = jest.spyOn(guilds, 'findOneAndUpdate').mockImplementationOnce((...args) => {
          publish.mockRestore();
          return guilds.findOneAndUpdate(...args).pre(async () => {
            const rotated = await apps.configure({
              applicationId,
              actorId: owner,
              expectedRevision: revision,
              operationId: randomUUID(),
              claimTtlMs: 60000,
              credentials,
            });
            if (!rotated.ok) throw Error(rotated.code);
          });
        });
        await expect(grants.connect({ ...command(), expectedRevision })).resolves.toEqual({
          ok: false,
          code: 'application_changed',
        });
        const visible = await grants.read(applicationId, first.guildId);
        expect(visible).toEqual(
          kind === 'first install'
            ? null
            : expect.objectContaining({ state: 'disconnected', revision: expectedRevision }),
        );
      }),
  );

  it('rejects a stale authorized callback but preserves published grants through credential rotation', () =>
    tenant(async () => {
      const original = command();
      expect((await grants.connect(original)).ok).toBe(true);
      const rotated = await apps.configure({
        applicationId,
        actorId: owner,
        expectedRevision: revision,
        operationId: randomUUID(),
        claimTtlMs: 60000,
        credentials,
      });
      expect(rotated.ok).toBe(true);
      await expect(grants.connect(original)).resolves.toMatchObject({
        ok: true,
        guild: { revision: original.operationId },
      });
      expect(await grants.connect({ ...command(), guildId: '44' })).toEqual({
        ok: false,
        code: 'application_changed',
      });
      expect(await grants.read(applicationId, '33')).toMatchObject({
        state: 'active',
        revision: original.operationId,
      });
      expect(
        await tenantStorage.run({ tenantId: 'other' }, () => grants.read(applicationId, '33')),
      ).toBeNull();
    }));

  it.each(['installer', 'owner'])('removes grants during %s erasure', (kind) =>
    tenant(async () => {
      const added = await grants.connect(command());
      if (!added.ok) throw Error(added.code);
      await eraseChannelPersistenceForUser(db, {
        userId: kind === 'owner' ? owner : installer,
        tenantId,
      });
      expect(await grants.read(applicationId, '33')).toBeNull();
      expect(await createGuildModel(db).exists({ _id: added.guild.installationId })).toBeNull();
    }),
  );
});
