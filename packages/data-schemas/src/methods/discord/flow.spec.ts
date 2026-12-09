import mongoose from 'mongoose';
import { randomBytes, randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createDiscordApplicationStorage } from './application';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordInstallStorage } from './flow';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('Discord install states on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const scope = <T>(tenantId: string, work: () => Promise<T>) =>
    tenantStorage.run({ tenantId }, work);
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  const tenant = 'install-state';
  const user = new mongoose.Types.ObjectId();
  const applicationId = '123456789012345678';
  const revision = randomUUID();
  const start = () => ({
    applicationId,
    applicationRevision: revision,
    userId: String(user),
    stateHash: randomBytes(32).toString('hex'),
    sessionHash: randomBytes(32).toString('hex'),
    expiresAt: new Date(Date.now() + 60000),
  });
  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    createModels(db);
    await scope(tenant, async () => {
      await db.models.User.collection.insertOne({ _id: user, tenantId: tenant });
      const result = await createDiscordApplicationStorage(db).configure({
        applicationId,
        actorId: String(user),
        operationId: revision,
        claimTtlMs: 60000,
        credentials: {
          botUserId: applicationId,
          publicKey: 'ab'.repeat(32),
          encryptedBotToken: 'encrypted',
          encryptedClientSecret: 'encrypted',
        },
      });
      if (!result.ok) throw new Error('Failed to configure test application');
    });
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  it('only consumes the matching tenant, user and browser session once', async () => {
    const store = createDiscordInstallStorage(db);
    const input = start();
    await expect(scope(tenant, () => store.start(input))).resolves.toMatchObject({ ok: true });
    const { stateHash, sessionHash, userId } = input;
    const claim = { stateHash, sessionHash, userId, now: new Date() };
    const rejected = { ok: false, error: { code: 'invalid_state' } };
    await expect(scope('foreign', () => store.consume(claim))).resolves.toEqual(rejected);
    await expect(
      scope(tenant, () => store.consume({ ...claim, sessionHash: 'a'.repeat(64) })),
    ).resolves.toEqual(rejected);
    await expect(
      scope(tenant, () =>
        store.consume({ ...claim, userId: String(new mongoose.Types.ObjectId()) }),
      ),
    ).resolves.toEqual(rejected);
    const results = await scope(tenant, () =>
      Promise.all([store.consume(claim), store.consume(claim)]),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results).toContainEqual(rejected);
  });

  it('rejects expired state even before the TTL monitor runs', async () => {
    const store = createDiscordInstallStorage(db);
    const input = start();
    await expect(scope(tenant, () => store.start(input))).resolves.toMatchObject({ ok: true });
    await expect(
      scope(tenant, () =>
        store.consume({ ...input, now: new Date(input.expiresAt.getTime() + 1) }),
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_state' } });
  });
});
