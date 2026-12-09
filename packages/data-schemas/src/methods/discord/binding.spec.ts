import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { GuildRecord } from '~/models/discord/guild';
import { eraseChannelPersistenceForUser } from '../channelErasure';
import { createDiscordApplicationStorage } from './application';
import { createBindingModel } from '~/models/discord/binding';
import { createDiscordDirectoryStorage } from './directory';
import { createGuildModel } from '~/models/discord/guild';
import { createDiscordBindingStorage } from './binding';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordGuildStorage } from './guild';
import { createUserMethods } from '../user';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('Discord destination bindings on %s', (topology) => {
  const tenantId = 'acme';
  const tenant = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId }, run);
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet;
  let storage: ReturnType<typeof createDiscordBindingStorage>;
  let guilds: ReturnType<typeof createDiscordGuildStorage>;
  let actorId: string;
  let owner: string;
  let installer: string;
  let applicationId: string;
  let installationId: string;
  let applicationRevision: string;
  let installationRevision: string;

  const assignment = () => ({
    applicationId,
    installationId,
    applicationRevision,
    installationRevision,
    guildId: '44',
    externalChannelId: '55',
    operationId: randomUUID(),
    agentId: 'agent',
    actorId,
  });

  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    db.set('strictQuery', true);
    await db.connect(server.getUri(), { autoIndex: false });
    createModels(db);
    storage = createDiscordBindingStorage(db);
    guilds = createDiscordGuildStorage(db);
  }, 60000);

  beforeEach(() =>
    tenant(async () => {
      const users = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId());
      [owner, installer, actorId] = users.map(String);
      await db.models.User.collection.insertMany(users.map((_id) => ({ _id, tenantId })));
      applicationId = String(BigInt('0x' + owner.slice(-12)));
      applicationRevision = randomUUID();
      installationRevision = randomUUID();
      const app = await createDiscordApplicationStorage(db).configure({
        applicationId,
        actorId: owner,
        operationId: applicationRevision,
        claimTtlMs: 60000,
        credentials: {
          botUserId: '22',
          publicKey: 'ad'.repeat(32),
          encryptedBotToken: 'cipher',
          encryptedClientSecret: 'cipher',
        },
      });
      if (!app.ok) throw Error(app.code);
      const guild = await guilds.connect({
        applicationId,
        applicationRevision,
        guildId: '44',
        actorId: installer,
        name: 'Guild',
        operationId: installationRevision,
        claimTtlMs: 60000,
      });
      if (!guild.ok) throw Error(guild.code);
      installationId = guild.guild.installationId;
    }),
  );
  afterAll(async () => {
    await db.disconnect();
    await server?.stop();
  });

  it('pages only live grants for this agent and tenant using the agent index', () =>
    tenant(async () => {
      const agentId = 'agent-' + randomUUID();
      const channels = [
        { externalChannelId: '57', channelName: 'librechat' },
        { externalChannelId: '58' },
        { externalChannelId: '59', channelName: 'ops' },
      ];
      for (const channel of channels) {
        const input = { ...assignment(), agentId, ...channel };
        expect((await storage.assign(input)).ok).toBe(true);
      }
      const first = await storage.list(agentId, 2);
      expect(first.bindings.map((row) => row.externalChannelId)).toEqual(['57', '58']);
      expect(first.bindings[0]).toMatchObject({
        serverName: 'Guild',
        channelName: 'librechat',
        guildId: '44',
        installationId,
      });
      expect(first.bindings[1].channelName).toBeUndefined();
      expect(first.next).toBeDefined();
      const last = await storage.list(agentId, 2, first.next);
      expect(last.bindings.map((row) => row.externalChannelId)).toEqual(['59']);
      expect(last.bindings[0].channelName).toBe('ops');
      expect(last.next).toBeUndefined();
      const renamed = await storage.assign({
        ...assignment(),
        agentId,
        externalChannelId: '57',
        expectedRevision: first.bindings[0].revision,
        channelName: 'support',
      });
      expect(renamed.ok).toBe(true);
      expect((await storage.list(agentId, 2)).bindings[0].channelName).toBe('support');
      await expect(
        tenantStorage.run({ tenantId: 'elsewhere' }, () => storage.list(agentId, 2)),
      ).resolves.toEqual({ bindings: [] });
      expect(await createBindingModel(db).collection.indexes()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: { tenantId: 1, 'current.agentId': 1, _id: 1 } }),
        ]),
      );
      await guilds.disconnect(applicationId, '44', installationRevision, randomUUID());
      expect((await storage.list(agentId, 3)).bindings).toEqual([]);
    }));

  it('elects one binding, replaces it at its revision and rejects a delayed unbind', () =>
    tenant(async () => {
      const candidates = [assignment(), assignment()];
      const results = await Promise.all(candidates.map((input) => storage.assign(input)));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      const winner = candidates[results[0].ok ? 0 : 1];
      await expect(storage.assign(winner)).resolves.toEqual({
        ok: true,
        revision: winner.operationId,
      });
      const next = { ...assignment(), agentId: 'next', expectedRevision: winner.operationId };
      await expect(storage.assign(next)).resolves.toEqual({ ok: true, revision: next.operationId });
      await expect(storage.read(winner, winner.operationId)).resolves.toBeNull();
      await expect(storage.read(next, next.operationId)).resolves.toMatchObject({
        agentId: 'next',
      });
      await expect(storage.remove({ ...next, operationId: randomUUID() })).resolves.toEqual({
        ok: false,
        code: 'binding_changed',
      });
      const removal = { ...next, expectedRevision: next.operationId, operationId: randomUUID() };
      await expect(storage.remove(removal)).resolves.toEqual({
        ok: true,
        revision: removal.operationId,
      });
      await expect(storage.remove(removal)).resolves.toEqual({
        ok: true,
        revision: removal.operationId,
      });
      await expect(storage.assign(winner)).resolves.toEqual({ ok: false, code: 'binding_changed' });
      await expect(storage.read(winner)).resolves.toBeNull();
      const observed = await storage.revision(winner);
      expect(observed).toBe(removal.operationId);
      await expect(
        storage.assign({ ...assignment(), expectedRevision: observed ?? undefined }),
      ).resolves.toMatchObject({ ok: true });
    }));

  it('hides an interrupted first publication and allows retry with the same operation', () =>
    tenant(async () => {
      const input = assignment();
      const model = createBindingModel(db);
      const failure = jest.spyOn(model, 'updateOne');
      failure.mockImplementation((...args) => {
        failure.mockRestore();
        const stage = model.updateOne(...args);
        jest.spyOn(model, 'updateOne').mockImplementationOnce(() => {
          throw Error('interrupted');
        });
        return stage;
      });
      try {
        await expect(storage.assign(input)).rejects.toThrow('interrupted');
      } finally {
        jest.restoreAllMocks();
      }
      await expect(storage.read(input)).resolves.toBeNull();
      await expect(storage.assign(input)).resolves.toEqual({
        ok: true,
        revision: input.operationId,
      });
    }));

  it('rejects a grant when an unbind finishes during the authority read', () =>
    tenant(async () => {
      const input = assignment();
      const saved = await storage.assign(input);
      if (!saved.ok) throw Error(saved.code);
      const model = createBindingModel(db);
      const check = jest.spyOn(model, 'exists').mockImplementationOnce((...args) => {
        check.mockRestore();
        return model.exists(...args).pre(async () => {
          const removal = await storage.remove({
            ...input,
            expectedRevision: input.operationId,
            operationId: randomUUID(),
          });
          if (!removal.ok) throw Error(removal.code);
        });
      });
      await expect(storage.read(input, input.operationId)).resolves.toBeNull();
    }));

  it('isolates tenants and suppresses disconnected guild grants', () =>
    tenant(async () => {
      const input = assignment();
      await storage.assign(input);
      await expect(
        tenantStorage.run({ tenantId: 'other' }, () => storage.read(input)),
      ).resolves.toBeNull();
      await expect(storage.read({ ...input, externalChannelId: '56' })).resolves.toBeNull();
      await guilds.disconnect(applicationId, input.guildId, installationRevision, randomUUID());
      await expect(storage.read(input)).resolves.toBeNull();
      await expect(
        storage.assign({ ...assignment(), expectedRevision: input.operationId }),
      ).resolves.toEqual({ ok: false, code: 'installation_changed' });
      await expect(
        storage.remove({
          ...input,
          expectedRevision: input.operationId,
          operationId: randomUUID(),
        }),
      ).resolves.toMatchObject({ ok: true });
    }));

  it.each(['expiry', 'supersession'])(
    'preserves the visible revision during replacement %s',
    (race) =>
      tenant(async () => {
        const first = assignment();
        const saved = await storage.assign(first);
        if (!saved.ok) throw Error(saved.code);
        const next = { ...assignment(), expectedRevision: first.operationId, agentId: 'staged' };
        const model = createBindingModel(db);
        const stage = jest.spyOn(model, 'updateOne').mockImplementationOnce((...args) => {
          stage.mockRestore();
          return model.updateOne(...args).post(async () => {
            expect(await storage.read(first)).toMatchObject({ token: first.operationId });
            expect(await storage.revision(first)).toBe(first.operationId);
            if (race === 'expiry') {
              await model.updateOne(
                { 'pending.token': next.operationId },
                {
                  $set: { 'pending.expiresAt': new Date(0) },
                },
              );
            } else {
              const winner = { ...next, operationId: randomUUID(), agentId: 'winner' };
              expect(await storage.assign(winner)).toEqual({
                ok: true,
                revision: winner.operationId,
              });
            }
          });
        });
        await expect(storage.assign(next)).resolves.toEqual({ ok: false, code: 'binding_changed' });
        await expect(storage.read(first)).resolves.toMatchObject({
          agentId: race === 'expiry' ? first.agentId : 'winner',
        });
        if (race === 'expiry') {
          await expect(
            storage.assign({ ...next, operationId: randomUUID() }),
          ).resolves.toMatchObject({ ok: true });
        }
      }),
  );

  it('cancels a replacement that resumes between the erasure sweeps', () =>
    tenant(async () => {
      const first = { ...assignment(), actorId: installer };
      const prior = await storage.assign(first);
      if (!prior.ok) throw Error(prior.code);
      const next = { ...assignment(), expectedRevision: first.operationId };
      const model = createBindingModel(db);
      let resume!: () => void;
      let notify!: () => void;
      const paused = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const intercept = jest.spyOn(model, 'updateOne').mockImplementationOnce((...args) => {
        intercept.mockRestore();
        const stage = model.updateOne(...args);
        const publish = jest.spyOn(model, 'updateOne').mockImplementationOnce((...params) => {
          publish.mockRestore();
          return model.updateOne(...params).pre(async () => {
            notify();
            await gate;
          });
        });
        return stage;
      });
      const writing = storage.assign(next);
      await paused;
      const sweep = jest.spyOn(model, 'updateMany').mockImplementationOnce((...args) => {
        sweep.mockRestore();
        return model.updateMany(...args).post(async () => {
          resume();
          await writing;
        });
      });
      try {
        await eraseChannelPersistenceForUser(db, { userId: actorId, tenantId });
      } finally {
        resume();
        jest.restoreAllMocks();
      }
      await expect(writing).resolves.toEqual({ ok: false, code: 'binding_changed' });
      await expect(storage.read(first)).resolves.toMatchObject({
        createdBy: installer,
        token: first.operationId,
      });
      await expect(
        model.exists({ installationId, 'current.createdBy': actorId }),
      ).resolves.toBeNull();
    }));
  it.each(['same owner', 'new owner'])(
    'rejects a stale erasure snapshot with a %s replacement',
    (kind) =>
      tenant(async () => {
        const rows = createGuildModel(db);
        const records = db.connection.db!.collection<GuildRecord>(rows.collection.name);
        const original = await records.findOne({ _id: installationId });
        if (!original) throw Error('Expected the original installation');
        const revision = randomUUID();
        const deleteMany = rows.collection.deleteMany.bind(rows.collection);
        let staleCount: number | undefined;
        const delayed = jest
          .spyOn(rows.collection, 'deleteMany')
          .mockImplementationOnce(async (filter, options) => {
            await records.replaceOne(
              { _id: installationId, revision: installationRevision },
              {
                ...original,
                revision,
                createdBy: kind === 'same owner' ? installer : actorId,
              },
            );
            const result = await deleteMany(filter, options);
            staleCount = result.deletedCount;
            return result;
          });
        try {
          await createUserMethods(db).deleteUserById(installer);
        } finally {
          delayed.mockRestore();
        }
        expect(staleCount).toBe(0);
        const remaining = await guilds.identify(installationId);
        expect(remaining?.revision ?? null).toBe(kind === 'same owner' ? null : revision);
      }),
  );

  it('resumes interrupted account erasure while remaining guild records cannot grant authority', () =>
    tenant(async () => {
      const input = assignment();
      await expect(storage.assign(input)).resolves.toMatchObject({ ok: true });
      const second = await guilds.connect({
        applicationId,
        applicationRevision,
        guildId: '45',
        actorId: installer,
        name: 'Second',
        operationId: randomUUID(),
        claimTtlMs: 60000,
      });
      if (!second.ok) throw Error(second.code);
      const rows = createGuildModel(db);
      const directory = createDiscordDirectoryStorage(db);
      const users = createUserMethods(db, {
        getChannelStorageConfig: async () => ({ erasureBatchSize: 1 }),
      });
      const deleteMany = rows.collection.deleteMany.bind(rows.collection);
      const interrupted = jest
        .spyOn(rows.collection, 'deleteMany')
        .mockImplementationOnce(deleteMany)
        .mockRejectedValueOnce(new Error('interrupted sweep'));
      try {
        await expect(users.deleteUserById(installer)).rejects.toThrow('interrupted sweep');
      } finally {
        interrupted.mockRestore();
      }
      expect(await rows.countDocuments({ createdBy: installer })).toBe(1);
      expect(await guilds.read(applicationId, '44')).toBeNull();
      expect(await guilds.read(applicationId, '45')).toBeNull();
      expect(await guilds.identify(second.guild.installationId)).toBeNull();
      expect(await storage.read(input)).toBeNull();
      expect(
        (await directory.guilds()).items.some((row) => row.applicationId === applicationId),
      ).toBe(false);
      await expect(users.deleteUserById(installer)).resolves.toMatchObject({ deletedCount: 1 });
      await expect(users.deleteUserById(installer)).resolves.toMatchObject({ deletedCount: 0 });
      expect(await rows.countDocuments({ createdBy: installer })).toBe(0);
    }));

  it.each(['owner', 'installer', 'actor'] as const)('erases the binding for a deleted %s', (role) =>
    tenant(async () => {
      const input = assignment();
      await storage.assign(input);
      const userId = { owner, installer, actor: actorId }[role];
      await eraseChannelPersistenceForUser(db, { userId, tenantId });
      await expect(storage.read(input)).resolves.toBeNull();
      await expect(
        createBindingModel(db).exists({ installationId, 'current.createdBy': actorId }),
      ).resolves.toBeNull();
    }),
  );

  it('rejects publication when admission checks stall past the lease lifetime', () =>
    tenant(async () => {
      const input = { ...assignment(), claimTtlMs: 1000 };
      const guildRows = createGuildModel(db);
      const originalFindOne = guildRows.findOne.bind(guildRows);
      let checks = 0;
      const slow = jest.spyOn(guildRows, 'findOne').mockImplementation((...args) => {
        checks++;
        const query = originalFindOne(...(args as Parameters<typeof guildRows.findOne>));
        if (checks === 2) {
          return query.post(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1150));
          });
        }
        return query;
      });
      try {
        await expect(storage.assign(input)).resolves.toEqual({
          ok: false,
          code: 'binding_changed',
        });
      } finally {
        slow.mockRestore();
      }
      expect(await storage.read(input)).toBeNull();
    }));

  it('reads recorded grants after guild disconnect so managers can remove them', () =>
    tenant(async () => {
      const input = assignment();
      const bound = await storage.assign(input);
      if (!bound.ok) throw Error(bound.code);
      await guilds.disconnect(applicationId, '44', installationRevision, randomUUID());
      expect(await storage.read(input, bound.revision)).toBeNull();
      expect(await storage.recorded(input, bound.revision)).toMatchObject({
        agentId: input.agentId,
        token: bound.revision,
      });
      await expect(
        storage.remove({ ...input, expectedRevision: bound.revision, operationId: randomUUID() }),
      ).resolves.toMatchObject({ ok: true });
      expect(await storage.recorded(input, bound.revision)).toBeNull();
    }));
});
