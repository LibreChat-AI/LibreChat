import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createApplicationModel } from '~/models/discord/application';
import { createDiscordDirectoryStorage } from './directory';
import { createGuildModel } from '~/models/discord/guild';
import { closeResponseScopes } from '../responseScope';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('Discord operator directory on %s', (topology) => {
  const db = new mongoose.Mongoose();
  let mongo: MongoMemoryReplSet | MongoMemoryServer;
  const tenantId = 'directory-suite';
  const scoped = <T>(id: string, work: () => Promise<T>) =>
    tenantStorage.run({ tenantId: id }, work);
  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    createModels(db);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });
  it('continues past an erased owner and excludes stale, pending and foreign records', async () => {
    const directory = createDiscordDirectoryStorage(db);
    const owner = new mongoose.Types.ObjectId();
    const erased = new mongoose.Types.ObjectId();
    const revision = randomUUID();
    await scoped(tenantId, async () => {
      await db.models.User.collection.insertMany([owner, erased].map((_id) => ({ _id, tenantId })));
      const apps = createApplicationModel(db);
      const application = {
        tenantId,
        revision,
        generation: revision,
        botUserId: '44',
        publicKey: 'ab'.repeat(32),
        encryptedBotToken: 'secret',
        encryptedClientSecret: 'secret',
      };
      await apps.create([
        { ...application, _id: '11', createdBy: String(erased) },
        { ...application, _id: '22', createdBy: String(owner) },
        {
          ...application,
          _id: '33',
          createdBy: String(owner),
          pendingUntil: new Date(Date.now() + 60000),
        },
      ]);
      await closeResponseScopes(db, { userId: String(erased), tenantId });
      const guilds = createGuildModel(db);
      const guild = {
        applicationId: '22',
        tenantId,
        createdBy: String(owner),
        applicationOwner: String(owner),
        revision,
        generation: revision,
        credentialEpoch: 0,
        state: 'active' as const,
        name: 'Guild',
      };
      await guilds.create([
        { ...guild, _id: randomUUID(), guildId: '101' },
        { ...guild, _id: randomUUID(), guildId: '102', generation: randomUUID() },
        { ...guild, _id: randomUUID(), guildId: '103', state: 'pending' },
        { ...guild, _id: randomUUID(), guildId: '104', createdBy: String(erased) },
      ]);
      const page = await directory.applications(undefined, 1);
      expect(page).toEqual({ items: [], next: '11' });
      expect(await directory.applications(page.next, 1)).toEqual({
        items: [
          {
            applicationId: '22',
            revision,
            botUserId: '44',
            publicKey: application.publicKey,
            name: undefined,
          },
        ],
      });
      expect((await directory.guilds()).items.map((row) => row.guildId)).toEqual(['101']);
    });
    await scoped('other', async () => {
      expect((await directory.applications()).items).toEqual([]);
      expect((await directory.guilds()).items).toEqual([]);
    });
  });
});
