import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import {
  createDiscordApplicationStorage,
  createDiscordDirectoryStorage,
  createDiscordBindingStorage,
  createDiscordGuildStorage,
  createDiscordInstallStorage,
  createModels,
  tenantStorage,
} from '@librechat/data-schemas';
import { createDiscordDeploymentKeys, discordCredentialScope } from './keys';
import { createDiscordManagementService } from './service';
import { encryptCredential } from '~/crypto/credentials';
import { createDiscordProviderClient } from './client';

// Credential encryption captures the key when data-schemas loads.
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'ab'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

describe.each(['standalone', 'replica set'])('Discord management service on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const tenantId = 'management';
  const user = new mongoose.Types.ObjectId();
  const principal = { id: String(user), tenantId };
  const applicationId = '123456789012345678';
  const scope = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
  const current = createDiscordDeploymentKeys(process.env);
  const day = 86_400_000;
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    createModels(db);
  }, 60000);
  beforeEach(async () => {
    await scope(async () => {
      await db.models.User.collection.updateOne(
        { _id: user },
        { $set: { tenantId, role: 'ADMIN' } },
        { upsert: true },
      );
      await db.models.DiscordApplication?.deleteMany({});
    });
  });
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  type Answer = (url: string, token: string) => Response | undefined;
  function fixture(revoke = false, keys = current, answer?: Answer) {
    const applications = createDiscordApplicationStorage(db);
    const states = createDiscordInstallStorage(db);
    const logError = jest.fn();
    const provider = createDiscordProviderClient({
      config: {
        redirectUri: 'https://chat.example/callback',
        botPermissions: '0',
        maxResponseBytes: 8192,
        requestTimeoutMs: 1000,
      },
      fetch: async (url, init) => {
        if (revoke) await db.models.User.updateOne({ _id: user }, { $set: { role: 'USER' } });
        const auth = new Headers(init.headers).get('authorization') ?? '';
        const answered = answer?.(url, auth.replace(/^Bot /, ''));
        if (answered) return answered;
        const data = url.endsWith('/applications/@me')
          ? {
              id: applicationId,
              name: 'Bot',
              verify_key: 'ab'.repeat(32),
              bot_require_code_grant: true,
            }
          : { id: applicationId, bot: true };
        return new Response(JSON.stringify(data));
      },
    });
    const guilds = createDiscordGuildStorage(db);
    const service = createDiscordManagementService({
      applications,
      bindings: createDiscordBindingStorage(db),
      directory: createDiscordDirectoryStorage(db),
      pageSize: 50,
      canShare: async () => false,
      states,
      guilds,
      provider,
      logError,
      canManage: async (actor) =>
        Boolean(
          await db.models.User.exists({ _id: actor.id, tenantId: actor.tenantId, role: 'ADMIN' }),
        ),
      settings: async () => ({
        enabled: true,
        flowLifetimeMs: 60000,
        applicationClaimTtlMs: 60000,
        commandRecreationTtlMs: 60000,
        iconRefreshMs: day,
      }),
      keys,
    });
    return { service, applications, guilds, provider, logError };
  }
  it('rejects malformed installation IDs before reading credentials or writing diagnostics', () =>
    scope(async () => {
      const { service, applications, logError } = fixture();
      const read = jest.spyOn(applications, 'read');
      await expect(
        service.start(principal, { applicationId, installationId: 'abc' }, 'a'.repeat(43)),
      ).resolves.toEqual({ ok: false, error: { code: 'invalid_input' } });
      expect(read).not.toHaveBeenCalled();
      expect(logError).not.toHaveBeenCalled();
    }));
  it('stops credential publication when management permission changes during verification', () =>
    scope(async () => {
      const { service, applications } = fixture(true);
      const write = jest.spyOn(applications, 'configure');
      await expect(
        service.configure(principal, {
          applicationId,
          botToken: 'test-bot',
          clientSecret: 'test-secret',
        }),
      ).resolves.toEqual({ ok: false, error: { code: 'forbidden' } });
      expect(write).not.toHaveBeenCalled();
      expect(await applications.read(applicationId)).toBeNull();
    }));
  it('binds persisted installation state to the published application revision', () =>
    scope(async () => {
      const { service, applications } = fixture();
      const result = await service.configure(principal, {
        applicationId,
        botToken: 'test-bot',
        clientSecret: 'test-secret',
      });
      if (!result.ok) throw new Error(result.error.code);
      expect(await applications.read(applicationId)).toMatchObject({
        revision: result.value.revision,
      });
      await expect(
        service.start(principal, { applicationId }, 'b'.repeat(43)),
      ).resolves.toMatchObject({ ok: true });
      const state = await db.models.DiscordInstall.findOne({ userId: principal.id }).lean();
      expect(state).toMatchObject({ tenantId, applicationRevision: result.value.revision });
    }));
  it('seals new credentials to the tenant, application and generation', () =>
    scope(async () => {
      const keys = current;
      const { service, applications } = fixture();
      const result = await service.configure(principal, {
        applicationId,
        botToken: 'test-bot',
        clientSecret: 'test-secret',
      });
      if (!result.ok) throw new Error(result.error.code);
      const stored = await applications.credentials(applicationId);
      if (!stored) throw new Error('missing application');
      expect(stored.encryptedBotToken).toMatch(/^v4:/);
      expect(stored.encryptedClientSecret).toMatch(/^v4:/);
      const bound = discordCredentialScope(tenantId, applicationId, stored.generation);
      await expect(keys.open('cred', stored.encryptedBotToken, bound)).resolves.toBe('test-bot');
      await expect(keys.open('cred', stored.encryptedClientSecret, bound)).resolves.toBe(
        'test-secret',
      );
      for (const moved of [
        discordCredentialScope('other', applicationId, stored.generation),
        discordCredentialScope(tenantId, '123456789012345679', stored.generation),
        discordCredentialScope(tenantId, applicationId, 'another-generation'),
      ])
        await expect(keys.open('cred', stored.encryptedBotToken, moved)).rejects.toMatchObject({
          code: 'tampered',
        });
      const rotated = await service.configure(principal, {
        applicationId,
        botToken: 'next-bot',
        expectedRevision: result.value.revision,
      });
      if (!rotated.ok) throw new Error(rotated.error.code);
      const next = await applications.credentials(applicationId);
      if (!next) throw new Error('missing application');
      expect(next.generation).toBe(stored.generation);
      expect(next.encryptedClientSecret).toBe(stored.encryptedClientSecret);
      await expect(keys.open('cred', next.encryptedBotToken, bound)).resolves.toBe('next-bot');
    }));
  it('lets another manager take an app over only with its bot token', () =>
    scope(async () => {
      const { service, applications } = fixture();
      const first = await service.configure(principal, {
        applicationId,
        botToken: 'test-bot',
        clientSecret: 'test-secret',
      });
      if (!first.ok) throw new Error(first.error.code);
      const other = new mongoose.Types.ObjectId();
      await db.models.User.collection.insertOne({ _id: other, tenantId, role: 'ADMIN' });
      const manager = { id: String(other), tenantId };
      const save = { applicationId, expectedRevision: first.value.revision };
      await expect(service.configure(manager, save)).resolves.toEqual({
        ok: false,
        error: { code: 'owner_token_required' },
      });
      // The move of its servers and links is interrupted once.
      jest
        .spyOn(db.models.DiscordBinding, 'updateMany')
        .mockRejectedValueOnce(new Error('offline'));
      await expect(service.configure(manager, { ...save, botToken: 'test-bot' })).resolves.toEqual({
        ok: false,
        error: { code: 'unavailable' },
      });
      const moving = await applications.credentials(applicationId);
      expect(moving).toMatchObject({ createdBy: manager.id, moving: true });
      // Saving again unchanged finishes the move instead of only sealing the stored envelopes.
      const taken = await service.configure(manager, {
        applicationId,
        expectedRevision: moving?.revision,
      });
      if (!taken.ok) throw new Error(taken.error.code);
      const stored = await applications.credentials(applicationId);
      if (!stored) throw new Error('missing application');
      expect(stored.createdBy).toBe(manager.id);
      expect(stored.moving).toBeUndefined();
      // The kept secret moves to the new generation the token is sealed to.
      const bound = discordCredentialScope(tenantId, applicationId, stored.generation);
      await expect(current.open('cred', stored.encryptedBotToken, bound)).resolves.toBe('test-bot');
      await expect(current.open('cred', stored.encryptedClientSecret, bound)).resolves.toBe(
        'test-secret',
      );
    }));
  it('reads credentials stored in the earlier format and seals them again on rotation', () =>
    scope(async () => {
      const keys = current;
      const { service, applications } = fixture();
      const operationId = '0d0b1c63-9d0b-4b1e-8a3e-6a4f0c0a9d11';
      await applications.configure({
        actorId: principal.id,
        applicationId,
        operationId,
        claimTtlMs: 60000,
        credentials: {
          publicKey: 'ab'.repeat(32),
          botUserId: applicationId,
          encryptedBotToken: await encryptCredential('earlier-bot'),
          encryptedClientSecret: await encryptCredential('earlier-secret'),
        },
      });
      await expect(
        service.start(principal, { applicationId }, 'c'.repeat(43)),
      ).resolves.toMatchObject({ ok: true });
      const rotated = await service.configure(principal, {
        applicationId,
        clientSecret: 'next-secret',
        expectedRevision: operationId,
      });
      if (!rotated.ok) throw new Error(rotated.error.code);
      const stored = await applications.credentials(applicationId);
      if (!stored) throw new Error('missing application');
      const bound = discordCredentialScope(tenantId, applicationId, stored.generation);
      await expect(keys.open('cred', stored.encryptedBotToken, bound)).resolves.toBe('earlier-bot');
      expect(stored.encryptedBotToken).toMatch(/^v4:/);
      await expect(keys.open('cred', stored.encryptedClientSecret, bound)).resolves.toBe(
        'next-secret',
      );
    }));
  it('seals kept credentials with the new key when saved during a key rotation', () =>
    scope(async () => {
      const first = await fixture().service.configure(principal, {
        applicationId,
        botToken: 'test-bot',
        clientSecret: 'test-secret',
      });
      if (!first.ok) throw new Error(first.error.code);
      const next = 'cd'.repeat(32);
      const rotated = createDiscordDeploymentKeys({
        CREDS_KEY: next,
        CREDS_KEY_PREVIOUS: process.env.CREDS_KEY,
      });
      const { service, applications } = fixture(false, rotated);
      const before = await applications.credentials(applicationId);
      await expect(
        service.start(principal, { applicationId }, 'd'.repeat(43)),
      ).resolves.toMatchObject({ ok: true });
      const saved = await service.configure(principal, {
        applicationId,
        expectedRevision: first.value.revision,
      });
      if (!saved.ok) throw new Error(saved.error.code);
      const stored = await applications.credentials(applicationId);
      if (!stored) throw new Error('missing application');
      const only = createDiscordDeploymentKeys({ CREDS_KEY: next });
      const bound = discordCredentialScope(tenantId, applicationId, stored.generation);
      await expect(only.open('cred', stored.encryptedBotToken, bound)).resolves.toBe('test-bot');
      await expect(only.open('cred', stored.encryptedClientSecret, bound)).resolves.toBe(
        'test-secret',
      );
      await expect(current.open('cred', stored.encryptedBotToken, bound)).rejects.toMatchObject({
        code: 'unknown_key',
      });
      // Re-sealing publishes no new revision, so registered commands and admission keep matching.
      expect(saved.value.revision).toBe(first.value.revision);
      expect(stored).toMatchObject({
        revision: first.value.revision,
        credentialEpoch: before?.credentialEpoch,
      });
    }));

  describe('application ID squatting', () => {
    const otherTenant = 'squatter';
    const otherUser = new mongoose.Types.ObjectId();
    const other = { id: String(otherUser), tenantId: otherTenant };
    const input = { applicationId, botToken: 'bad-bot', clientSecret: 'test-secret' };
    const raw = () =>
      db.connection.collection<{ _id: string; tenantId?: string }>(
        db.models.DiscordApplication.collection.collectionName,
      );
    const rows = () => raw().countDocuments({ _id: applicationId });
    const row = () => raw().findOne({ _id: applicationId });
    const refuse: Answer = (_url, token) =>
      token === 'bad-bot' ? new Response('{}', { status: 401 }) : undefined;
    const foreign: Answer = (url, token) =>
      token === 'bad-bot' && url.endsWith('/applications/@me')
        ? new Response(
            JSON.stringify({
              id: '123456789012345699',
              name: 'Other',
              verify_key: 'cd'.repeat(32),
              bot_require_code_grant: true,
            }),
          )
        : undefined;
    beforeEach(async () => {
      await db.models.User.collection.updateOne(
        { _id: otherUser },
        { $set: { tenantId: otherTenant, role: 'ADMIN' } },
        { upsert: true },
      );
      await db.models.DiscordApplication.collection.deleteMany({});
    });
    afterAll(() => db.models.DiscordApplication.collection.deleteMany({}));

    it.each([
      ['a token Discord rejects', refuse, 'provider_refused'],
      ['a token for another application', foreign, 'application_changed'],
    ] as const)('writes no reservation for %s', (_name, answer, code) =>
      scope(async () => {
        const { service, applications } = fixture(false, current, answer);
        const configure = jest.spyOn(applications, 'configure');
        await expect(service.configure(principal, input)).resolves.toEqual({
          ok: false,
          error: { code },
        });
        expect(configure).not.toHaveBeenCalled();
        expect(await rows()).toBe(0);
        const claimed = await tenantStorage.run({ tenantId: otherTenant }, () =>
          fixture(false, current, answer).service.configure(other, {
            ...input,
            botToken: 'test-bot',
          }),
        );
        expect(claimed).toMatchObject({ ok: true });
        expect(await row()).toMatchObject({ tenantId: otherTenant });
      }),
    );

    it('keeps a bad-token attempt from reserving an ID in either tenant', async () => {
      await tenantStorage.run({ tenantId: otherTenant }, async () => {
        const { service } = fixture(false, current, refuse);
        expect(await service.configure(other, input)).toMatchObject({ ok: false });
      });
      expect(await rows()).toBe(0);
      const owned = await scope(() =>
        fixture(false, current, refuse).service.configure(principal, {
          ...input,
          botToken: 'test-bot',
        }),
      );
      if (!owned.ok) throw new Error(owned.error.code);
      const before = await row();
      await tenantStorage.run({ tenantId: otherTenant }, async () => {
        const { service } = fixture(false, current, refuse);
        expect(await service.configure(other, input)).toMatchObject({ ok: false });
      });
      expect(await rows()).toBe(1);
      expect(await row()).toEqual(before);
    });
  });

  describe('server icons', () => {
    const hash = 'ab'.repeat(16);
    const guildIds = ['223456789012345671', '223456789012345672', '223456789012345673'];
    const reads: string[] = [];
    const icons: Answer = (url) => {
      const id = /\/guilds\/(\d+)$/.exec(url)?.[1];
      if (!id) return undefined;
      reads.push(id);
      return new Response(JSON.stringify({ id, name: 'Server', icon: hash }));
    };
    const rejected: Answer = (url) => {
      const id = /\/guilds\/(\d+)$/.exec(url)?.[1];
      if (!id) return undefined;
      reads.push(id);
      return new Response('{}', { status: 401 });
    };
    /**
     * The answer to call `n` of what a refresh asks. A refresh runs after its page has answered, and
     * nothing tells the page when it ends, so the tests follow what it asks last.
     */
    async function answered<T, A extends unknown[]>(
      spy: jest.SpyInstance<Promise<T>, A>,
      n: number,
    ): Promise<T> {
      const deadline = Date.now() + 10_000;
      while (spy.mock.results.length < n) {
        if (Date.now() > deadline)
          throw new Error(`${spy.getMockName()} was not called ${n} times`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return spy.mock.results[n - 1].value;
    }
    async function seed(answer: Answer) {
      const { service, applications, guilds, provider } = fixture(false, current, answer);
      const app = await service.configure(principal, {
        applicationId,
        botToken: 'test-bot',
        clientSecret: 'test-secret',
      });
      if (!app.ok) throw new Error(app.error.code);
      const stored = await createDiscordApplicationStorage(db).read(applicationId);
      if (!stored) throw new Error('missing application');
      await db.models.DiscordGuild.deleteMany({});
      const row = (guildId: string, extra: object) => ({
        _id: randomUUID(),
        tenantId,
        applicationId,
        generation: stored.generation,
        credentialEpoch: stored.credentialEpoch,
        applicationOwner: principal.id,
        createdBy: principal.id,
        guildId,
        name: 'Server',
        revision: randomUUID(),
        state: 'active',
        ...extra,
      });
      await db.models.DiscordGuild.create([
        row(guildIds[0], {}),
        row(guildIds[1], { icon: 'cd'.repeat(16), iconCheckedAt: new Date() }),
        row(guildIds[2], { iconCheckedAt: new Date(Date.now() - 2 * day) }),
      ]);
      reads.length = 0;
      return {
        service,
        stale: jest.spyOn(guilds, 'stale').mockName('stale'),
        claim: jest.spyOn(guilds, 'claimIcon').mockName('claimIcon'),
        store: jest.spyOn(guilds, 'storeIcon').mockName('storeIcon'),
        read: jest.spyOn(provider, 'guildIcon').mockName('guildIcon'),
        credentials: jest.spyOn(applications, 'credentials').mockName('credentials'),
      };
    }

    it('reads only missing or stale icons, once per window', () =>
      scope(async () => {
        const { service, stale, store } = await seed(icons);
        const page = await service.guilds(principal);
        if (!page.ok) throw new Error(page.error.code);
        expect(page.value.guilds.find((g) => g.guildId === guildIds[1])?.icon).toBe(
          'cd'.repeat(16),
        );
        const due = await answered(stale, 1);
        expect(due.map((guild) => guild.guildId).sort()).toEqual([guildIds[0], guildIds[2]]);
        await answered(store, 1);
        await answered(store, 2);
        expect(reads.sort()).toEqual([guildIds[0], guildIds[2]]);
        await service.guilds(principal);
        expect(await answered(stale, 2)).toEqual([]);
        expect(reads).toHaveLength(2);
        const next = await service.guilds(principal);
        if (!next.ok) throw new Error(next.error.code);
        expect(next.value.guilds.filter((g) => g.icon === hash)).toHaveLength(2);
      }));

    it('saves app images on configure and re-reads them only when stale', () =>
      scope(async () => {
        let appReads = 0;
        const images: Answer = (url) => {
          if (!url.endsWith('/applications/@me')) return undefined;
          appReads++;
          return new Response(
            JSON.stringify({
              id: applicationId,
              name: 'Bot',
              icon: hash,
              bot: { id: applicationId, avatar: 'cd'.repeat(16) },
              verify_key: 'ab'.repeat(32),
              bot_require_code_grant: true,
            }),
          );
        };
        const { service, applications } = fixture(false, current, images);
        const saved = await service.configure(principal, {
          applicationId,
          botToken: 'test-bot',
          clientSecret: 'test-secret',
        });
        if (!saved.ok) throw new Error(saved.error.code);
        const stale = jest.spyOn(applications, 'staleIcons').mockName('staleIcons');
        const store = jest.spyOn(applications, 'storeIcon').mockName('storeIcon');
        const list = async () => {
          const page = await service.applications(principal);
          if (!page.ok) throw new Error(page.error.code);
          return page.value.applications[0];
        };
        expect(await list()).toMatchObject({ icon: hash, avatar: 'cd'.repeat(16) });
        expect(await answered(stale, 1)).toEqual([]);
        const fresh = appReads;
        const app = db.models.DiscordApplication;
        await app.updateOne({ _id: applicationId }, { $set: { iconCheckedAt: new Date(0) } });
        await app.updateOne({ _id: applicationId }, { $unset: { icon: '' } });
        await list();
        expect(await answered(stale, 2)).toEqual([applicationId]);
        await answered(store, 1);
        expect(appReads).toBe(fresh + 1);
        expect(await list()).toMatchObject({ icon: hash });
        expect(await answered(stale, 3)).toEqual([]);
        await app.updateOne(
          { _id: applicationId },
          { $set: { iconCheckedAt: new Date(0), healthStatus: 'token_invalid' } },
        );
        await list();
        expect(await answered(stale, 4)).toEqual([]);
        expect(appReads).toBe(fresh + 1);
      }));

    it('does not retry a server whose read the token was refused for', () =>
      scope(async () => {
        const { service, claim, read, credentials } = await seed(rejected);
        await service.guilds(principal);
        await answered(read, 1);
        await new Promise((resolve) => setImmediate(resolve));
        // A refusal stops the app's batch, so one stale server is read and the other waits.
        expect(claim).toHaveBeenCalledTimes(1);
        await service.guilds(principal);
        await answered(read, 2);
        expect(reads.sort()).toEqual([guildIds[0], guildIds[2]]);
        await db.models.DiscordApplication.updateOne(
          { _id: applicationId },
          { $set: { healthStatus: 'token_invalid' } },
        );
        await db.models.DiscordGuild.updateMany({}, { $unset: { iconCheckedAt: '' } });
        // Two pages, so that the first refresh had the time of a whole one to go on.
        for (const n of [3, 4]) {
          await service.guilds(principal);
          await answered(credentials, n);
        }
        expect(claim).toHaveBeenCalledTimes(2);
        expect(reads).toHaveLength(2);
      }));
  });
});
