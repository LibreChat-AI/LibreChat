import mongoose from 'mongoose';
import { randomUUID, createHash } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createApplicationModel } from '~/models/discord/application';
import { eraseChannelPersistenceForUser } from '../channelErasure';
import { createConsentModel } from '~/models/discord/consent';
import { finishDiscordConfirmation } from './confirmation';
import { createGuildModel } from '~/models/discord/guild';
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
    installationOwner: userId,
    applicationOwner: userId,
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
      const revision = randomUUID();
      await createApplicationModel(db).create({
        _id: scope.applicationId,
        tenantId,
        revision,
        createdBy: userId,
        generation: revision,
        credentialEpoch: 1,
        registration: {
          revision,
          token: randomUUID(),
          generation: scope.registrationGeneration,
          version: 1,
          status: { state: 'registered' },
          intents: {},
          owned: {},
        },
      });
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
      const retry = {
        ...input,
        revision: issued.revision,
        userId,
        label: 'Display label',
        confirmationHash,
      };
      expect((await storage.accept(retry, async () => true))?.revision).toBe(accepted.revision);
      expect(await storage.accept(retry, async () => false)).toBeNull();
      expect(
        await storage.accept({ ...retry, revision: randomUUID() }, async () => true),
      ).toBeNull();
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
      expect(
        (await storage.actor({ ...scope, registrationGeneration: randomUUID() }))?.revision,
      ).toBe(active?.revision);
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
        expect(await storage.ticket(input.ticketHash, async () => true)).toBeNull();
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
  it.each(['installationOwner', 'applicationOwner'] as const)(
    'purges pending tickets by %s even after the grant is gone',
    (field) =>
      scoped(async () => {
        const scope = destination();
        const owner = new mongoose.Types.ObjectId();
        await db.models.User.collection.insertOne({ _id: owner, tenantId });
        const row = await storage.issue(
          { ...scope, [field]: String(owner) },
          worker('74'),
          ticket(),
        );
        if (!row) throw new Error('expected pending ticket');
        await eraseChannelPersistenceForUser(db, { userId: String(owner), tenantId });
        expect(await createConsentModel(db).exists({ linkId: row.linkId })).toBeNull();
      }),
  );
  it('resumes dependent erasure and preserves personal revocation during ordinary loss of visibility', () =>
    scoped(async () => {
      const operator = String(new mongoose.Types.ObjectId());
      const grant = destination();
      const guilds = createGuildModel(db);
      const consents = createConsentModel(db);
      await guilds.create({
        _id: grant.installationId,
        tenantId,
        applicationId: grant.applicationId,
        guildId: grant.guildId,
        generation: randomUUID(),
        credentialEpoch: 1,
        applicationOwner: operator,
        createdBy: operator,
        state: 'active',
        revision: randomUUID(),
      });
      const add = async (actorId: string, installationId: string) => {
        const row = {
          ...grant,
          installationId,
          actorId,
          tenantId,
          linkId: randomUUID(),
          userId,
          revision: randomUUID(),
          ticketHash: hash(randomUUID()),
          issuedBy: '51',
          state: 'active' as const,
          label: 'Display',
          expiresAt: new Date(Date.now() + 60000),
        };
        await consents.create(row);
        return row;
      };
      const first = await add('51', grant.installationId);
      await add('52', grant.installationId);
      const other = await add('53', randomUUID());
      await guilds.updateOne({ _id: grant.installationId }, { $set: { state: 'disconnected' } });
      expect(await consents.countDocuments({ installationId: grant.installationId, userId })).toBe(
        2,
      );
      expect(await storage.revoke(userId, first.linkId, first.revision)).toBe(true);
      expect(await storage.personal(userId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ linkId: first.linkId, state: 'revoked' }),
          expect.objectContaining({ linkId: other.linkId, state: 'active' }),
        ]),
      );
      expect(await storage.personal(operator)).toEqual([]);
      expect(
        await tenantStorage.run({ tenantId: 'different' }, () => storage.personal(userId)),
      ).toEqual([]);
      const original = consents.collection.deleteMany.bind(consents.collection);
      const interruption = jest
        .spyOn(consents.collection, 'deleteMany')
        .mockImplementationOnce(original)
        .mockRejectedValueOnce(new Error('interrupted'));
      try {
        await expect(
          eraseChannelPersistenceForUser(
            db,
            { userId: operator, tenantId },
            { erasureBatchSize: 1 },
          ),
        ).rejects.toThrow('interrupted');
      } finally {
        interruption.mockRestore();
      }
      expect(await consents.countDocuments({ installationId: grant.installationId })).toBe(1);
      expect(await guilds.exists({ _id: grant.installationId })).toBeTruthy();
      await eraseChannelPersistenceForUser(db, { userId: operator, tenantId });
      await eraseChannelPersistenceForUser(db, { userId: operator, tenantId });
      expect(await consents.countDocuments({ installationId: grant.installationId })).toBe(0);
      expect(await consents.exists({ linkId: other.linkId, userId })).toBeTruthy();
    }));

  it('rejects older issue events and releases a staged browser acceptance after a permission outage', () =>
    scoped(async () => {
      const scope = destination();
      const first = ticket();
      const second = ticket();
      await storage.issue(scope, worker('81'), first);
      const newer = await storage.issue(scope, worker('82'), second);
      if (!newer) throw new Error('new ticket missing');
      expect(await storage.issue(scope, worker('81'), first)).toBeNull();
      expect(await storage.ticket(second.ticketHash, async () => false)).toBeNull();
      await expect(
        storage.ticket(second.ticketHash, async () => {
          throw new Error('permission read unavailable');
        }),
      ).rejects.toThrow('permission read unavailable');
      const input = {
        ticketHash: second.ticketHash,
        revision: newer.revision,
        userId,
        label: 'Name',
        confirmationHash: hash('button'),
      };
      await expect(
        storage.accept(input, async () => {
          throw new Error('unavailable');
        }),
      ).rejects.toThrow('unavailable');
      expect((await storage.ticket(second.ticketHash, async () => true))?.state).toBe('pending');
      expect((await storage.ticket(second.ticketHash, async () => true))?.userId).toBeUndefined();
      await createConsentModel(db).updateOne(
        { revision: newer.revision },
        { $set: { expiresAt: new Date(0) } },
      );
      expect(await storage.issue(scope, worker('82'), second)).toBeNull();
    }));

  it('fences out a paused confirmation helper once an expired receipt is cleared and replaced', () =>
    scoped(async () => {
      const scope = { ...destination(), applicationId: '11', channelId: '31', actorId: '41' };
      const revision = randomUUID();
      const applications = createApplicationModel(db);
      await applications.create({
        _id: scope.applicationId,
        tenantId,
        revision,
        createdBy: userId,
        generation: revision,
        credentialEpoch: 1,
        registration: {
          revision,
          token: randomUUID(),
          generation: scope.registrationGeneration,
          version: 1,
          status: { state: 'registered' },
          intents: {},
          owned: {},
        },
      });
      const input = ticket();
      const pending = await storage.issue(scope, worker('91'), input);
      if (!pending) throw new Error('expected pending ticket');
      const confirmationHash = hash(randomUUID());
      const accepted = await storage.accept(
        { ...input, revision: pending.revision, userId, label: 'Name', confirmationHash },
        async () => true,
      );
      if (!accepted) throw new Error('expected accepted ticket');
      const confirmInput = {
        referenceHash: confirmationHash,
        revision: accepted.revision,
        expiresAt: new Date(Date.now() + 60000),
      };
      const consents = createConsentModel(db);
      let releaseFirst!: () => void;
      let firstPaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        firstPaused = resolve;
      });
      const resumeFirst = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      // Pause worker A's activation right after it read a valid server clock.
      const spy = jest.spyOn(consents, 'updateOne').mockImplementationOnce((...args) => {
        spy.mockRestore();
        return consents.updateOne(...args).pre(async () => {
          firstPaused();
          await resumeFirst;
        });
      });
      const firstAttempt = storage.confirm(scope, worker('92'), confirmInput);
      await paused;
      // Expire worker A's receipt so worker B clears it (bumping confirmationEpoch) and elects B.
      await applications.updateOne(
        { _id: scope.applicationId, tenantId },
        { $set: { 'confirmation.leaseUntil': new Date(0) } },
      );
      // Let worker A wake up right after worker B elects B (before B activates consent).
      const originalUpdateOne = consents.updateOne.bind(consents);
      const secondSpy = jest.spyOn(consents, 'updateOne').mockImplementation((...args) => {
        const filter = args[0] as unknown as Record<string, unknown>;
        if (filter.state === 'accepted' && 'expiresAt' in filter) {
          secondSpy.mockRestore();
          return originalUpdateOne(...args).pre(async () => {
            releaseFirst();
            await firstAttempt;
          });
        }
        return originalUpdateOne(...args);
      });
      try {
        const secondResult = await storage.confirm(scope, worker('93'), confirmInput);
        expect(secondResult?.state).toBe('active');
        expect(secondResult?.confirmedBy).toBe('93');
        expect(await firstAttempt).toBeNull();
      } finally {
        releaseFirst();
        secondSpy.mockRestore();
      }
    }));

  it('fences a paused helper when the consent ticket expires before the receipt lease', () =>
    scoped(async () => {
      const scope = { ...destination(), applicationId: '12', channelId: '32', actorId: '42' };
      const revision = randomUUID();
      const applications = createApplicationModel(db);
      await applications.create({
        _id: scope.applicationId,
        tenantId,
        revision,
        createdBy: userId,
        generation: revision,
        credentialEpoch: 1,
        registration: {
          revision,
          token: randomUUID(),
          generation: scope.registrationGeneration,
          version: 1,
          status: { state: 'registered' },
          intents: {},
          owned: {},
        },
      });
      const input = ticket();
      const pending = await storage.issue(scope, worker('94'), input);
      if (!pending) throw new Error('expected pending ticket');
      const confirmationHash = hash(randomUUID());
      const accepted = await storage.accept(
        { ...input, revision: pending.revision, userId, label: 'Name', confirmationHash },
        async () => true,
      );
      if (!accepted) throw new Error('expected accepted ticket');
      const confirmInput = {
        referenceHash: confirmationHash,
        revision: accepted.revision,
        expiresAt: new Date(Date.now() + 60000),
      };
      const consents = createConsentModel(db);
      let releaseFirst!: () => void;
      let firstPaused!: () => void;
      const paused = new Promise<void>((resolve) => {
        firstPaused = resolve;
      });
      const resumeFirst = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      // Pause worker A right after it reads a server clock predating ticket expiry.
      const spy = jest.spyOn(consents, 'updateOne').mockImplementationOnce((...args) => {
        spy.mockRestore();
        return consents.updateOne(...args).pre(async () => {
          firstPaused();
          await resumeFirst;
        });
      });
      const firstAttempt = storage.confirm(scope, worker('95'), confirmInput);
      await paused;
      // Expire only the consent ticket while worker A's receipt lease and active expiry remain valid.
      await consents.updateOne(
        { tenantId, applicationId: scope.applicationId, linkId: accepted.linkId },
        { $set: { expiresAt: new Date(0) } },
      );
      try {
        // Recovery finishes worker A's receipt, observes zero activation match, bumps confirmationEpoch, and clears the receipt.
        const app = await applications
          .findOne({ _id: scope.applicationId, tenantId })
          .select('+confirmation')
          .lean();
        expect(app?.confirmation).toBeDefined();
        await finishDiscordConfirmation(
          db,
          { _id: scope.applicationId, tenantId },
          app!.confirmation!,
        );
        const afterRecovery = await consents.findOne({ linkId: accepted.linkId }).lean();
        expect(afterRecovery?.state).toBe('accepted');
        expect(afterRecovery?.confirmationEpoch).toBe(1);
        const cleared = await applications
          .findOne({ _id: scope.applicationId, tenantId })
          .select('+confirmation')
          .lean();
        expect(cleared?.confirmation).toBeUndefined();
        releaseFirst();
        expect(await firstAttempt).toBeNull();
        const finalRow = await consents.findOne({ linkId: accepted.linkId }).lean();
        expect(finalRow?.state).toBe('accepted');
      } finally {
        releaseFirst();
        await firstAttempt.catch(() => {});
      }
    }));
});
