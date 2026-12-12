import mongoose from 'mongoose';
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
    const service = createDiscordManagementService({
      applications,
      bindings: createDiscordBindingStorage(db),
      directory: createDiscordDirectoryStorage(db),
      pageSize: 50,
      canShare: async () => false,
      states,
      guilds: createDiscordGuildStorage(db),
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
      }),
      keys,
    });
    return { service, applications, logError };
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
        credentialEpoch: first.value.credentialEpoch,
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
});
