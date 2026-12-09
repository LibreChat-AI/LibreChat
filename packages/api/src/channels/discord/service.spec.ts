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
import { encryptCredential, decryptCredential } from '~/crypto/credentials';
import { createDiscordManagementService } from './service';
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

  function fixture(revoke = false) {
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
      fetch: async (url) => {
        if (revoke) await db.models.User.updateOne({ _id: user }, { $set: { role: 'USER' } });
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
      canManage: async () =>
        Boolean(await db.models.User.exists({ _id: user, tenantId, role: 'ADMIN' })),
      settings: async () => ({
        enabled: true,
        flowLifetimeMs: 60000,
        applicationClaimTtlMs: 60000,
        commandRecreationTtlMs: 60000,
      }),
      encrypt: encryptCredential,
      decrypt: decryptCredential,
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
});
