import mongoose from 'mongoose';
import { randomUUID, createHash } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { eraseChannelPersistenceForUser } from '../channelErasure';
import { createConsentModel } from '~/models/discord/consent';
import { createDiscordConsentStorage } from './consent';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
describe.each(['standalone', 'replica set'])('Discord destination consent on %s', (topology) => {
  const tenantId = 'acme';
  const scoped = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId }, run);
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet;
  let storage: ReturnType<typeof createDiscordConsentStorage>;
  let userId: string;
  const destination = () => ({
    applicationId: '10',
    guildId: '20',
    channelId: '30',
    actorId: '40',
    installationId: randomUUID(),
    bindingRevision: randomUUID(),
    registrationGeneration: randomUUID(),
  });
  const worker = (eventId: string) => ({ eventId, leaseUntil: new Date(Date.now() + 60000) });
  const ticket = () => ({
    ticketHash: hash(randomUUID()),
    linkId: randomUUID(),
    expiresAt: new Date(Date.now() + 60000),
  });
  beforeAll(async () => {
    server =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(server.getUri(), { autoIndex: false });
    createModels(db);
    storage = createDiscordConsentStorage(db);
  }, 60000);
  beforeEach(async () => {
    const id = new mongoose.Types.ObjectId();
    userId = String(id);
    await db.models.User.collection.insertOne({ _id: id, tenantId });
  });
  afterAll(async () => {
    await db.disconnect();
    await server?.stop();
  });

  it('requires a separate actor-bound confirmation and converges on event replay', () =>
    scoped(async () => {
      const scope = destination();
      const input = ticket();
      const issued = await storage.issue(scope, worker('51'), input);
      if (!issued) throw new Error('expected pending ticket');
      const again = await storage.issue(scope, worker('51'), input);
      expect(again?.revision).toBe(issued.revision);
      const confirmationHash = hash(randomUUID());
      const accepted = await storage.accept(
        { ...input, revision: issued.revision, userId, label: 'Display label', confirmationHash },
        async () => true,
      );
      if (!accepted) throw new Error('expected accepted ticket');
      expect((await storage.actor(scope))?.state).toBe('accepted');
      const confirm = {
        referenceHash: confirmationHash,
        revision: accepted.revision,
        expiresAt: new Date(Date.now() + 60000),
      };
      expect(
        await storage.confirm(
          { ...scope, registrationGeneration: randomUUID() },
          worker('52'),
          confirm,
        ),
      ).toBeNull();
      expect(await storage.confirm({ ...scope, actorId: '41' }, worker('52'), confirm)).toBeNull();
      expect(
        await storage.confirm({ ...scope, bindingRevision: randomUUID() }, worker('52'), confirm),
      ).toBeNull();
      expect(
        await storage.confirm(scope, { eventId: '52', leaseUntil: new Date(0) }, confirm),
      ).toBeNull();
      const active = await storage.confirm(scope, worker('52'), confirm);
      expect(active?.state).toBe('active');
      expect((await storage.confirm(scope, worker('52'), confirm))?.revision).toBe(
        active?.revision,
      );
      expect(await storage.confirm(scope, worker('53'), confirm)).toBeNull();
      expect(await storage.revoke(userId, input.linkId, accepted.revision)).toBe(false);
      if (!active) throw new Error('expected active record');
      expect(await storage.revoke(userId, input.linkId, active.revision)).toBe(true);
      expect(await storage.actor(scope)).toBeNull();
      expect(await storage.confirm(scope, worker('52'), confirm)).toBeNull();
      expect(await storage.issue(scope, worker('51'), input)).toBeNull();
    }));

  it('drops an expired ticket and never exposes a ticket across tenants', () =>
    scoped(async () => {
      const scope = destination();
      const input = ticket();
      const pending = await storage.issue(scope, worker('61'), input);
      if (!pending) throw new Error('expected pending ticket');
      const accepted = await storage.accept(
        {
          ...input,
          revision: pending.revision,
          userId,
          label: 'Name',
          confirmationHash: hash('button'),
        },
        async () => true,
      );
      if (!accepted) throw new Error('expected accepted ticket');
      await tenantStorage.run({ tenantId: 'other' }, async () => {
        expect(await storage.ticket(input.ticketHash)).toBeNull();
        expect(await storage.actor(scope)).toBeNull();
      });
      await createConsentModel(db).updateOne(
        { linkId: input.linkId },
        { $set: { expiresAt: new Date(0) } },
      );
      expect(
        await storage.confirm(scope, worker('62'), {
          referenceHash: hash('button'),
          revision: accepted.revision,
          expiresAt: new Date(Date.now() + 60000),
        }),
      ).toBeNull();
    }));

  it('cancels staged acceptance if erasure runs during permission verification', () =>
    scoped(async () => {
      const scope = destination();
      const input = ticket();
      const pending = await storage.issue(scope, worker('71'), input);
      if (!pending) throw new Error('expected pending ticket');
      const accepted = await storage.accept(
        {
          ...input,
          revision: pending.revision,
          userId,
          label: 'Name',
          confirmationHash: hash('button'),
        },
        async () => {
          await eraseChannelPersistenceForUser(db, { userId, tenantId });
          return true;
        },
      );
      expect(accepted).toBeNull();
      await eraseChannelPersistenceForUser(db, { userId, tenantId });
      expect(await createConsentModel(db).countDocuments({ userId })).toBe(0);
      expect(await storage.actor(scope)).toBeNull();
    }));
});
