import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';
import { createApplicationModel } from '~/models/discord/application';
import { eraseChannelPersistenceForUser } from '../channelErasure';
import { createResponseScopeModel } from '~/models/responseScope';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createDiscordApplicationStorage } from './application';
import { createConsentModel } from '~/models/discord/consent';
import { createBindingModel } from '~/models/discord/binding';
import { createGuildModel } from '~/models/discord/guild';
import { tenantStorage } from '~/config/tenantContext';
import { closeResponseScopes } from '../responseScope';
import * as authority from './authority';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])(
  'Discord application publication on %s',
  (topology) => {
    const db = new mongoose.Mongoose();
    let server: MongoMemoryServer | MongoMemoryReplSet;
    const tenantId = 'acme';
    const tenant = <T>(run: () => Promise<T>, id = tenantId) =>
      tenantStorage.run({ tenantId: id }, run);
    let owner: string;
    let storage: ReturnType<typeof createDiscordApplicationStorage>;
    const request = () => ({
      applicationId: '12345',
      actorId: owner,
      operationId: randomUUID(),
      claimTtlMs: 60000,
      credentials: {
        botUserId: '789',
        publicKey: 'ad'.repeat(32),
        encryptedBotToken: 'ciphertext-bot',
        encryptedClientSecret: 'ciphertext-client',
      },
    });
    beforeAll(async () => {
      server =
        topology === 'standalone'
          ? await MongoMemoryServer.create()
          : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
      db.set('strictQuery', true);
      await db.connect(server.getUri(), { autoIndex: false });
      createModels(db);
      storage = createDiscordApplicationStorage(db);
    }, 60000);
    beforeEach(async () => {
      await createApplicationModel(db).collection.deleteMany({});
      owner = String(new mongoose.Types.ObjectId());
      await db.models.User.collection.insertOne({
        _id: new mongoose.Types.ObjectId(owner),
        tenantId,
      });
    });
    afterAll(async () => {
      await db.disconnect();
      await server?.stop();
    });

    it('reserves one global application and safely replays its publication', () =>
      tenant(async () => {
        const input = request();
        const [a, b] = await Promise.all([storage.configure(input), storage.configure(input)]);
        expect(a).toEqual(b);
        expect(a).toMatchObject({
          ok: true,
          application: { applicationId: input.applicationId, revision: input.operationId },
        });
        expect(await storage.read(input.applicationId)).toEqual(a.ok ? a.application : undefined);
        expect(JSON.stringify(a)).not.toContain('ciphertext');
        await expect(storage.configure(request())).resolves.toEqual({ ok: false, code: 'changed' });
        await tenant(async () => {
          const other = new mongoose.Types.ObjectId();
          await db.models.User.collection.insertOne({ _id: other, tenantId: 'other' });
          await expect(
            storage.configure({ ...request(), actorId: String(other) }),
          ).resolves.toEqual({ ok: false, code: 'changed' });
          await expect(storage.read(input.applicationId)).resolves.toBeNull();
        }, 'other');
      }));

    it('allows one rotation at the expected revision and rejects stale updates', () =>
      tenant(async () => {
        const first = request();
        await storage.configure(first);
        const candidates = [request(), request()].map((input) => ({
          ...input,
          expectedRevision: first.operationId,
        }));
        const results = await Promise.all(candidates.map((input) => storage.configure(input)));
        expect(results.filter((result) => result.ok)).toHaveLength(1);
        const winner = results.findIndex((result) => result.ok);
        await expect(storage.configure(candidates[winner])).resolves.toEqual(results[winner]);
        await expect(
          storage.configure({ ...request(), expectedRevision: first.operationId }),
        ).resolves.toEqual({ ok: false, code: 'changed' });
      }));

    it('moves servers, channels and member links to a manager who takes the app over', () =>
      tenant(async () => {
        const first = request();
        await storage.configure(first);
        const raw = (model: { collection: unknown }) =>
          model.collection as import('mongoose').mongo.Collection<Record<string, unknown>>;
        const guilds = raw(createGuildModel(db));
        const bindings = raw(createBindingModel(db));
        const consents = raw(createConsentModel(db));
        const owned = { tenantId, applicationId: first.applicationId, applicationOwner: owner };
        const generation = first.operationId;
        await guilds.insertMany([
          { ...owned, generation, guildId: '1', state: 'active', createdBy: owner },
          { ...owned, generation, guildId: '2', state: 'pending', createdBy: owner },
        ]);
        await bindings.insertOne({ ...owned, installationOwner: owner, externalChannelId: '3' });
        await consents.insertOne({ ...owned, installationOwner: owner, userId: owner });
        const manager = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: manager, tenantId });
        const takeover = {
          ...request(),
          actorId: String(manager),
          expectedRevision: first.operationId,
        };
        // The move is interrupted once; a later takeover finishes it before moving everything on.
        jest
          .spyOn(createBindingModel(db), 'updateMany')
          .mockRejectedValueOnce(new Error('offline'));
        await expect(storage.configure(takeover)).rejects.toThrow('offline');
        const next = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: next, tenantId });
        const later = {
          ...request(),
          actorId: String(next),
          expectedRevision: takeover.operationId,
        };
        await expect(storage.configure(later)).resolves.toMatchObject({
          ok: true,
          application: { createdBy: String(next), generation: later.operationId },
        });
        await expect(storage.configure(takeover)).resolves.toEqual({ ok: false, code: 'changed' });
        const moved = { applicationOwner: String(next) };
        await expect(
          guilds.find({ applicationId: first.applicationId }).toArray(),
        ).resolves.toEqual([
          expect.objectContaining({ ...moved, guildId: '1', generation: later.operationId }),
        ]);
        await expect(bindings.findOne({})).resolves.toMatchObject(moved);
        await expect(consents.findOne({})).resolves.toMatchObject(moved);
        await expect(
          createApplicationModel(db).exists({
            _id: first.applicationId,
            movedFrom: { $exists: true },
          }),
        ).resolves.toBeNull();
        await Promise.all([guilds, bindings, consents].map((rows) => rows.deleteMany({})));
      }));

    it('leaves member links with the owner when an earlier takeover writes late', () =>
      tenant(async () => {
        const first = request();
        await storage.configure(first);
        const bindings = createBindingModel(db);
        const owned = { tenantId, applicationId: first.applicationId, applicationOwner: owner };
        await bindings.collection.insertOne({
          ...owned,
          installationOwner: owner,
          externalChannelId: '3',
        });
        const manager = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: manager, tenantId });
        const takeover = {
          ...request(),
          actorId: String(manager),
          expectedRevision: first.operationId,
        };
        const back = { ...request(), expectedRevision: takeover.operationId };
        // The first link write of the takeover lands only after the owner took the app back.
        const update = bindings.updateMany.bind(bindings);
        jest
          .spyOn(bindings, 'updateMany')
          .mockImplementationOnce(((...args: Parameters<typeof update>) =>
            storage.configure(back).then(() => update(...args))) as typeof update);
        await storage.configure(takeover);
        await expect(storage.read(first.applicationId)).resolves.toMatchObject({
          createdBy: owner,
        });
        await expect(bindings.collection.findOne({})).resolves.toMatchObject({
          applicationOwner: owner,
        });
        await bindings.collection.deleteMany({});
      }));

    it('removes the servers and links a takeover had not moved yet', () =>
      tenant(async () => {
        const first = request();
        await storage.configure(first);
        const guilds = createGuildModel(db);
        const bindings = createBindingModel(db);
        const owned = { tenantId, applicationId: first.applicationId, applicationOwner: owner };
        await guilds.collection.insertOne({
          ...owned,
          _id: 'g1' as never,
          generation: first.operationId,
          guildId: '1',
          state: 'active',
          createdBy: owner,
        });
        await bindings.collection.insertOne({
          ...owned,
          installationId: 'g1',
          installationOwner: owner,
          externalChannelId: '3',
        });
        const manager = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: manager, tenantId });
        const takeover = {
          ...request(),
          actorId: String(manager),
          expectedRevision: first.operationId,
        };
        jest.spyOn(guilds, 'updateMany').mockRejectedValueOnce(new Error('offline'));
        await expect(storage.configure(takeover)).rejects.toThrow('offline');
        await expect(storage.remove(first.applicationId, takeover.operationId)).resolves.toEqual({
          ok: true,
        });
        await expect(guilds.collection.countDocuments({})).resolves.toBe(0);
        await expect(bindings.collection.countDocuments({})).resolves.toBe(0);
      }));

    it('keeps servers a takeover has not moved yet when the previous owner is erased', () =>
      tenant(async () => {
        const first = request();
        await storage.configure(first);
        const guilds = createGuildModel(db);
        await guilds.collection.insertOne({
          tenantId,
          applicationId: first.applicationId,
          applicationOwner: owner,
          generation: first.operationId,
          guildId: '1',
          state: 'active',
          revision: first.operationId,
          // Another manager installed this server; only the app changes hands.
          createdBy: String(new mongoose.Types.ObjectId()),
        });
        const manager = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: manager, tenantId });
        const takeover = {
          ...request(),
          actorId: String(manager),
          expectedRevision: first.operationId,
        };
        jest.spyOn(guilds, 'updateMany').mockRejectedValueOnce(new Error('offline'));
        await expect(storage.configure(takeover)).rejects.toThrow('offline');
        await eraseChannelPersistenceForUser(db, { userId: owner, tenantId });
        await expect(guilds.collection.findOne({ guildId: '1' })).resolves.toMatchObject({
          applicationOwner: String(manager),
          generation: takeover.operationId,
        });
        await guilds.collection.deleteMany({});
      }));

    it('erases an app taken over by a manager whose account is being deleted', () =>
      tenant(async () => {
        const first = request();
        await storage.configure(first);
        const manager = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: manager, tenantId });
        const takeover = {
          ...request(),
          actorId: String(manager),
          expectedRevision: first.operationId,
        };
        // The manager's deletion starts after the takeover checked them, before its write.
        jest
          .spyOn(authority, 'active')
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(false);
        await expect(storage.configure(takeover)).resolves.toEqual({
          ok: false,
          code: 'owner_unavailable',
        });
        await expect(
          createApplicationModel(db).exists({ _id: first.applicationId }),
        ).resolves.toBeNull();
      }));

    it('resumes an unpublished reservation without exposing it through reads', () =>
      tenant(async () => {
        const input = request();
        const model = createApplicationModel(db);
        await model.create({
          _id: input.applicationId,
          tenantId,
          createdBy: owner,
          generation: input.operationId,
          revision: input.operationId,
          pendingUntil: new Date(Date.now() + 60000),
        });
        await expect(storage.read(input.applicationId)).resolves.toBeNull();
        await expect(storage.configure(input)).resolves.toMatchObject({
          ok: true,
          application: { revision: input.operationId },
        });
      }));

    it('reports an active competing claim and lets its owner recover an expired claim', () =>
      tenant(async () => {
        const input = request();
        const model = createApplicationModel(db);
        const previous = randomUUID();
        await model.create({
          _id: input.applicationId,
          tenantId,
          createdBy: owner,
          generation: previous,
          revision: previous,
          pendingUntil: new Date(Date.now() + 60_000),
        });
        await expect(storage.configure(input)).resolves.toEqual({
          ok: false,
          code: 'claim_pending',
        });
        await model.updateOne(
          { _id: input.applicationId, revision: previous },
          { $set: { pendingUntil: new Date(0) } },
        );
        // Credentials are sealed to the generation of the publication that stores them.
        await expect(storage.configure(input)).resolves.toMatchObject({
          ok: true,
          application: { revision: input.operationId, generation: input.operationId },
        });
      }));

    it('keeps an expired publication private and permits recovery with a fresh token', () =>
      tenant(async () => {
        const input = request();
        const model = createApplicationModel(db);
        const spy = jest.spyOn(model, 'findOneAndUpdate').mockImplementationOnce((...args) => {
          spy.mockRestore();
          return model.findOneAndUpdate(...args).pre(async () => {
            await model.updateOne(
              { _id: input.applicationId, revision: input.operationId },
              { $set: { pendingUntil: new Date(0) } },
            );
          });
        });
        await expect(storage.configure(input)).resolves.toEqual({
          ok: false,
          code: 'claim_expired',
        });
        await expect(storage.read(input.applicationId)).resolves.toBeNull();
        await expect(storage.configure(request())).resolves.toMatchObject({ ok: true });
      }));

    it('retains the bot identity on credential rotation', () =>
      tenant(async () => {
        const input = request();
        await storage.configure(input);
        await expect(
          storage.configure({
            ...request(),
            expectedRevision: input.operationId,
            credentials: { ...input.credentials, botUserId: '790' },
          }),
        ).resolves.toEqual({ ok: false, code: 'changed' });
        await expect(storage.read(input.applicationId)).resolves.toMatchObject({
          botUserId: '789',
          revision: input.operationId,
        });
      }));

    it('prevents a delayed publication from restoring a deleted owner grant', () =>
      tenant(async () => {
        const input = request();
        const model = createApplicationModel(db);
        const spy = jest.spyOn(model, 'findOneAndUpdate').mockImplementationOnce((...args) => {
          spy.mockRestore();
          // Simulate the account-erasure sweep after admission and before the publication write.
          const query = model.findOneAndUpdate(...args);
          return query.pre(async () => {
            await closeResponseScopes(db, { userId: owner, tenantId });
            await eraseChannelPersistenceForUser(db, { userId: owner, tenantId });
          });
        });
        await expect(storage.configure(input)).resolves.toEqual({
          ok: false,
          code: 'owner_unavailable',
        });
        expect(await model.exists({ _id: input.applicationId })).toBeNull();
      }));
    it.each([{}, { tenantId: '' }, { tenantId: null }])(
      'erases an unpartitioned installation for owner %j',
      async (partition) => {
        const user = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: user, ...partition });
        await tenantStorage.run({ tenantId: undefined }, async () => {
          const input = { ...request(), actorId: String(user) };
          await expect(storage.configure(input)).resolves.toMatchObject({ ok: true });
          await closeResponseScopes(db, { userId: String(user), tenantId: '' });
          await expect(storage.read(input.applicationId)).resolves.toBeNull();
          await eraseChannelPersistenceForUser(db, { userId: String(user), tenantId: '' });
          expect(await createApplicationModel(db).exists({ _id: input.applicationId })).toBeNull();
          await expect(storage.read(input.applicationId)).resolves.toBeNull();
        });
      },
    );

    it('hides grants on owner closure and erases their credentials and queued prompts', () =>
      tenant(async () => {
        const input = request();
        await storage.configure(input);
        const inbox = createDiscordInboxModel(db).collection;
        await inbox.insertOne({
          tenantId,
          applicationId: input.applicationId,
          encryptedPayload: 'sealed',
          createdAt: new Date(Date.now() - 1000),
        });
        await closeResponseScopes(db, { userId: owner, tenantId });
        await expect(storage.read(input.applicationId)).resolves.toBeNull();
        await eraseChannelPersistenceForUser(db, { userId: owner, tenantId });
        expect(await createApplicationModel(db).exists({ _id: input.applicationId })).toBeNull();
        await expect(
          inbox.findOne({ applicationId: input.applicationId }),
        ).resolves.not.toHaveProperty('encryptedPayload');
        await expect(storage.configure(input)).resolves.toEqual({
          ok: false,
          code: 'owner_unavailable',
        });
      }));

    it('forces primary reads for owner and response-scope admission checks', () =>
      tenant(async () => {
        const input = request();
        const userFind = jest.spyOn(db.models.User.collection, 'findOne');
        const scopeFind = jest.spyOn(createResponseScopeModel(db).collection, 'findOne');
        try {
          await expect(storage.configure(input)).resolves.toMatchObject({ ok: true });
          await expect(storage.read(input.applicationId)).resolves.toMatchObject({
            applicationId: input.applicationId,
          });
          expect(userFind).toHaveBeenCalled();
          expect(scopeFind).toHaveBeenCalled();
          for (const [, options] of userFind.mock.calls) {
            expect(options?.readPreference).toMatchObject({ mode: 'primary' });
          }
          for (const [, options] of scopeFind.mock.calls) {
            expect(options?.readPreference).toMatchObject({ mode: 'primary' });
          }
        } finally {
          userFind.mockRestore();
          scopeFind.mockRestore();
        }
      }));

    it('enforces recreation intent expiry against database server time', () =>
      tenant(async () => {
        const input = request();
        await expect(storage.configure(input)).resolves.toMatchObject({ ok: true });
        const expiredToken = randomUUID();
        await expect(
          storage.saveRegistration({
            applicationId: input.applicationId,
            value: {
              token: expiredToken,
              revision: input.operationId,
              version: 1,
              status: { state: 'pending' },
              owned: { link: { id: '1', definition: 'old' } },
              intents: {
                link: { oldId: '1', revision: input.operationId, version: 1, expiresAt: 0 },
              },
            },
          }),
        ).resolves.toBe(true);
        await expect(
          storage.saveRegistration({
            applicationId: input.applicationId,
            expectedToken: expiredToken,
            intent: { name: 'link', oldId: '1' },
            value: {
              token: randomUUID(),
              revision: input.operationId,
              version: 1,
              status: { state: 'pending' },
              owned: { link: { id: '2', definition: 'new' } },
              intents: {},
            },
          }),
        ).resolves.toBe(false);
        const liveToken = randomUUID();
        await expect(
          storage.saveRegistration({
            applicationId: input.applicationId,
            expectedToken: expiredToken,
            value: {
              token: liveToken,
              revision: input.operationId,
              version: 1,
              status: { state: 'pending' },
              owned: { link: { id: '1', definition: 'old' } },
              intents: {
                link: {
                  oldId: '1',
                  revision: input.operationId,
                  version: 1,
                  expiresAt: Date.now() + 60_000,
                },
              },
            },
          }),
        ).resolves.toBe(true);
        await expect(
          storage.saveRegistration({
            applicationId: input.applicationId,
            expectedToken: liveToken,
            intent: { name: 'link', oldId: '1' },
            value: {
              token: randomUUID(),
              revision: input.operationId,
              version: 1,
              status: { state: 'pending' },
              owned: { link: { id: '2', definition: 'new' } },
              intents: {},
            },
          }),
        ).resolves.toBe(true);
      }));
  },
);
