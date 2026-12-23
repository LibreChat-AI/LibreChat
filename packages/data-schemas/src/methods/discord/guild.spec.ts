import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { ApplicationRecord } from '~/models/discord/application';
import type { GuildRecord } from '~/models/discord/guild';
import { createApplicationModel } from '~/models/discord/application';
import { eraseChannelPersistenceForUser } from '../channelErasure';
import { createDiscordApplicationStorage } from './application';
import { createConsentModel } from '~/models/discord/consent';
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

  it('connects a server again while a takeover has not moved it yet', () =>
    tenant(async () => {
      const first = command();
      await grants.connect(first);
      await expect(grants.connect(first)).resolves.toMatchObject({ ok: true });
      const next = randomUUID();
      jest.spyOn(createGuildModel(db), 'updateMany').mockRejectedValueOnce(new Error('offline'));
      const takeover = {
        applicationId,
        actorId: installer,
        expectedRevision: revision,
        operationId: next,
        credentials,
        claimTtlMs: 60000,
      };
      await expect(apps.configure(takeover)).rejects.toThrow('offline');
      const again = { ...command(), applicationRevision: next };
      await grants.connect(again);
      await expect(
        createGuildModel(db).countDocuments({ applicationId, guildId: '33' }),
      ).resolves.toBe(1);
      await expect(apps.read(applicationId)).resolves.not.toHaveProperty('moving');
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

  describe('batched erasure', () => {
    const guilds = () => createGuildModel(db);
    const consents = () => createConsentModel(db);
    const records = () => db.connection.db!.collection<GuildRecord>(guilds().collection.name);
    let guildId = 1000;
    const consent = (installationId: string, tenant = tenantId) =>
      consents().collection.insertOne({
        tenantId: tenant,
        installationId,
        applicationId,
        applicationOwner: 'operator',
        installationOwner: 'operator',
        guildId: '1',
        channelId: '2',
        actorId: '3',
        bindingRevision: randomUUID(),
        registrationGeneration: randomUUID(),
        linkId: randomUUID(),
        revision: randomUUID(),
        state: 'active',
        ticketHash: randomUUID(),
        issuedBy: '4',
        expiresAt: new Date(Date.now() + 60000),
      });
    const seed = async (createdBy: string, count: number, tenant = tenantId) => {
      const ids = Array.from({ length: count }, () => randomUUID()).sort();
      for (const _id of ids) {
        await records().insertOne({
          _id,
          tenantId: tenant,
          applicationId,
          generation: revision,
          credentialEpoch: 1,
          applicationOwner: 'operator',
          createdBy,
          guildId: String(guildId++),
          revision: randomUUID(),
          state: 'active',
        });
        await consent(_id, tenant);
      }
      return ids;
    };
    const left = async (ids: string[]) => ({
      guilds: await records().countDocuments({ _id: { $in: ids } }),
      consents: await consents().collection.countDocuments({ installationId: { $in: ids } }),
    });
    const erase = (erasureBatchSize: number) =>
      eraseChannelPersistenceForUser(db, { userId: installer, tenantId }, { erasureBatchSize });

    it('erases owned grants in bounded batches with one delete per batch', () =>
      tenant(async () => {
        const ids = await seed(installer, 5);
        const stranger = await seed(owner, 2);
        const elsewhere = await seed(installer, 2, 'elsewhere');
        const reads = jest.spyOn(guilds(), 'find');
        const deletes = jest.spyOn(guilds().collection, 'deleteMany');
        try {
          await erase(2);
          expect(deletes).toHaveBeenCalledTimes(3);
          expect(reads).toHaveBeenCalledTimes(4);
        } finally {
          reads.mockRestore();
          deletes.mockRestore();
        }
        expect(await left(ids)).toEqual({ guilds: 0, consents: 0 });
        expect(await left(stranger)).toEqual({ guilds: 2, consents: 2 });
        expect(await left(elsewhere)).toEqual({ guilds: 2, consents: 2 });
      }));

    it('keeps a grant whose revision moved after the batch read for the next batch', () =>
      tenant(async () => {
        const ids = await seed(installer, 3);
        const counts: number[] = [];
        const original = guilds().collection.deleteMany.bind(guilds().collection);
        const deletes = jest
          .spyOn(guilds().collection, 'deleteMany')
          .mockImplementation(async (filter, options) => {
            if (!counts.length) {
              await records().updateOne({ _id: ids[0] }, { $set: { revision: 'moved' } });
              await consent(ids[0]);
            }
            const result = await original(filter, options);
            counts.push(result.deletedCount);
            return result;
          });
        try {
          await erase(2);
        } finally {
          deletes.mockRestore();
        }
        expect(counts).toEqual([1, 2]);
        expect(await left(ids)).toEqual({ guilds: 0, consents: 0 });
      }));

    it('resumes after an interruption between the consent purge and the batch delete', () =>
      tenant(async () => {
        const ids = await seed(installer, 3);
        const deletes = jest
          .spyOn(guilds().collection, 'deleteMany')
          .mockRejectedValueOnce(new Error('interrupted'));
        try {
          await expect(erase(2)).rejects.toThrow('interrupted');
        } finally {
          deletes.mockRestore();
        }
        expect(await left(ids)).toEqual({ guilds: 3, consents: 1 });
        expect(await left(ids.slice(2))).toEqual({ guilds: 1, consents: 1 });
        await erase(2);
        expect(await left(ids)).toEqual({ guilds: 0, consents: 0 });
      }));

    it('fails instead of rereading an unchanged batch that deleted nothing', () =>
      tenant(async () => {
        const ids = await seed(installer, 2);
        const deletes = jest
          .spyOn(guilds().collection, 'deleteMany')
          .mockResolvedValue({ acknowledged: true, deletedCount: 0 });
        try {
          await expect(erase(2)).rejects.toThrow('Discord erasure made no progress');
          expect(deletes).toHaveBeenCalledTimes(1);
        } finally {
          deletes.mockRestore();
        }
        expect(await left(ids)).toEqual({ guilds: 2, consents: 0 });
      }));
  });
});
