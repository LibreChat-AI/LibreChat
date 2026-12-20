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

  it('preserves the newest ticket across concurrent deliveries and replays its saved revision', () =>
    scoped(async () => {
      for (const order of [
        ['62', '63'],
        ['63', '62'],
      ]) {
        const scope = destination();
        expect(await storage.issue(scope, worker('61'), ticket())).toBeTruthy();
        await Promise.all(order.map((id) => storage.issue(scope, worker(id), ticket())));
        const newest = await storage.actor(scope);
        expect(newest?.issuedBy).toBe('63');
        expect(await storage.issue(scope, worker('62'), ticket())).toBeNull();
        expect((await storage.issue(scope, worker('63'), ticket()))?.revision).toBe(
          newest?.revision,
        );
      }
    }));

  it('issues a link after a takeover left a slot with the previous owner', () =>
    scoped(async () => {
      const before = { ...destination(), applicationId: '11' };
      expect(await storage.issue(before, worker('71'), ticket())).toBeTruthy();
      const next = new mongoose.Types.ObjectId();
      await db.models.User.collection.insertOne({ _id: next, tenantId });
      const apps = createApplicationModel(db).collection;
      await apps.insertOne({ _id: '11' as never, tenantId, createdBy: String(next) });
      const after = { ...before, applicationOwner: String(next) };
      expect(await storage.issue(after, worker('72'), ticket())).toBeTruthy();
      await apps.deleteOne({ _id: '11' as never });
    }));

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
      // The accepting user may start over from the accepted ticket; nobody else may.
      const restart = { ...retry, revision: accepted.revision };
      expect((await storage.accept(restart, async () => true))?.revision).toBe(accepted.revision);
      expect(
        await storage.accept(
          { ...restart, userId: String(new db.Types.ObjectId()) },
          async () => true,
        ),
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
      expect(await storage.revoke(userId, input.linkId, accepted.revision)).toBeNull();
      if (!active) throw new Error('expected active record');
      const revoked = await storage.revoke(userId, input.linkId, active.revision);
      expect(revoked).toMatch(/^[0-9a-f-]{36}$/);
      expect(revoked).not.toBe(active.revision);
      expect((await storage.personal(userId))[0]?.revision).toBe(revoked);
      expect(await storage.actor(scope)).toBeNull();
      expect(await storage.confirm(scope, worker('52'), confirm)).toBeNull();
      expect(await storage.issue(scope, worker('51'), input)).toBeNull();
    }));

  async function registered(scope: ReturnType<typeof destination>) {
    const revision = randomUUID();
    await createApplicationModel(db).deleteMany({ _id: scope.applicationId });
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
  }
  async function accepted(scope: ReturnType<typeof destination>, eventId: string) {
    const input = { ...ticket(), actorHandle: 'alex.dev' };
    const issued = await storage.issue(scope, worker(eventId), input);
    if (!issued) throw new Error('expected pending ticket');
    const row = await storage.accept(
      { ...input, revision: issued.revision, userId, label: 'Display label' },
      async () => true,
    );
    if (!row) throw new Error('expected accepted ticket');
    return { input, row };
  }
  const window = () => ({
    expiresAt: new Date(Date.now() + 60000),
    leaseUntil: new Date(Date.now() + 60000),
  });

  it('activates only when the proven Discord account is the one that ran /link', () =>
    scoped(async () => {
      const scope = destination();
      await registered(scope);
      const { input, row } = await accepted(scope, '71');
      expect(row).toMatchObject({ actorHandle: 'alex.dev', pinEvents: [] });
      expect(row).not.toHaveProperty('confirmationHash');
      const proof = { ...input, revision: row.revision, userId, actorId: scope.actorId };
      const other = String(new mongoose.Types.ObjectId());
      await db.models.User.collection.insertOne({
        _id: new mongoose.Types.ObjectId(other),
        tenantId,
      });
      const refused = [
        storage.prove({ ...proof, ...window(), revision: randomUUID() }, async () => scope),
        storage.prove({ ...proof, ...window(), userId: other }, async () => scope),
        storage.prove({ ...proof, ...window(), ticketHash: hash('another') }, async () => scope),
        tenantStorage.run({ tenantId: 'other' }, () =>
          storage.prove({ ...proof, ...window() }, async () => scope),
        ),
      ];
      for (const attempt of refused) expect(await attempt).toEqual({ ok: false, code: 'invalid' });
      expect(await storage.prove({ ...proof, ...window() }, async () => null)).toEqual({
        ok: false,
        code: 'unavailable',
      });
      expect(
        await storage.prove({ ...proof, ...window(), leaseUntil: new Date(0) }, async () => scope),
      ).toEqual({ ok: false, code: 'unavailable' });
      expect(
        await storage.prove({ ...proof, ...window() }, async () => ({
          ...scope,
          registrationGeneration: randomUUID(),
        })),
      ).toEqual({ ok: false, code: 'unavailable' });
      expect((await storage.actor(scope))?.state).toBe('accepted');
      const proved = await storage.prove({ ...proof, ...window() }, async () => scope);
      expect(proved).toMatchObject({ ok: true, row: { state: 'active', userId } });
      expect(await storage.prove({ ...proof, ...window() }, async () => scope)).toMatchObject({
        ok: true,
        row: { state: 'active' },
      });
      expect(
        await storage.prove({ ...proof, ...window(), actorId: '41' }, async () => scope),
      ).toEqual({ ok: false, code: 'invalid' });
    }));

  it('revokes the ticket and detaches the browser user when another Discord account proves', () =>
    scoped(async () => {
      const scope = destination();
      await registered(scope);
      const { input, row } = await accepted(scope, '72');
      const proof = { ...input, revision: row.revision, userId, ...window() };
      const current = jest.fn(async () => scope);
      expect(await storage.prove({ ...proof, actorId: '41' }, current)).toEqual({
        ok: false,
        code: 'identity_mismatch',
      });
      expect(current).not.toHaveBeenCalled();
      const stored = await createConsentModel(db).findOne({ linkId: input.linkId }).lean();
      expect(stored).toMatchObject({ state: 'revoked' });
      for (const field of ['userId', 'label', 'actorHandle', 'acceptedFrom', 'pinEvents'])
        expect(stored).not.toHaveProperty(field);
      expect(await storage.personal(userId)).toEqual([]);
      expect(await storage.prove({ ...proof, actorId: scope.actorId }, current)).toEqual({
        ok: false,
        code: 'invalid',
      });
      expect(await storage.actor(scope)).toBeNull();
    }));

  it('counts one PIN attempt per interaction and revokes the ticket at the limit', () =>
    scoped(async () => {
      const scope = destination();
      await registered(scope);
      const { input, row } = await accepted(scope, '73');
      const attempt = (eventId: string, max = 2) =>
        storage.attempt(scope, { revision: row.revision, eventId, max });
      const interleaved = (eventId: string) => attempt(eventId, 3);
      expect(await interleaved('81')).toBe('counted');
      expect(await interleaved('82')).toBe('counted');
      // A retry of an earlier interaction after a newer one was counted costs nothing.
      expect(await interleaved('81')).toBe('repeat');
      expect(await interleaved('82')).toBe('repeat');
      expect(await attempt('81')).toBe('repeat');
      expect(
        await storage.attempt({ ...scope, actorId: '41' }, { ...row, eventId: '82', max: 2 }),
      ).toBeNull();
      // Two interactions are counted, so the limit of two is reached: nothing new is admitted.
      const results = await Promise.all([attempt('83'), attempt('84'), attempt('85')]);
      expect(results).toContain('exhausted');
      expect(results).not.toContain('counted');
      expect(await createConsentModel(db).findOne({ linkId: input.linkId }).lean()).toMatchObject({
        state: 'revoked',
      });
      expect(await attempt('86')).toBeNull();
      expect(
        await storage.confirm(scope, worker('87'), {
          revision: row.revision,
          expiresAt: new Date(Date.now() + 60000),
        }),
      ).toBeNull();
    }));

  it('reports the final allowed PIN attempt so a wrong code there can end the ticket', () =>
    scoped(async () => {
      const scope = destination();
      await registered(scope);
      const { input, row } = await accepted(scope, '75');
      const attempt = (eventId: string) =>
        storage.attempt(scope, { revision: row.revision, eventId, max: 2 });
      expect(await attempt('93')).toBe('counted');
      expect(await attempt('94')).toBe('last');
      // A retry of the final attempt, before the ticket was ended, is still final.
      expect(await attempt('93')).toBe('repeat');
      expect(await attempt('94')).toBe('last');
      await storage.exhaust(scope, row.revision);
      expect(await createConsentModel(db).findOne({ linkId: input.linkId }).lean()).toMatchObject({
        state: 'revoked',
      });
    }));

  it('lets a worker activate an accepted ticket by revision after its PIN was checked', () =>
    scoped(async () => {
      const scope = destination();
      await registered(scope);
      const { row } = await accepted(scope, '74');
      const confirm = { revision: row.revision, expiresAt: new Date(Date.now() + 60000) };
      expect(await storage.attempt(scope, { ...confirm, eventId: '91', max: 5 })).toBe('counted');
      expect(await storage.confirm({ ...scope, actorId: '41' }, worker('91'), confirm)).toBeNull();
      expect(await storage.confirm(scope, worker('91'), confirm)).toMatchObject({
        state: 'active',
        confirmedBy: '91',
      });
      expect(await storage.attempt(scope, { ...confirm, eventId: '92', max: 5 })).toBeNull();
    }));

  it('replaces an accepted but unproven ticket only when the newer /link asks for it', () =>
    scoped(async () => {
      const scope = destination();
      await registered(scope);
      const { row } = await accepted(scope, '75');
      const next = { ...ticket(), actorHandle: 'Not A Handle!' };
      expect(await storage.issue(scope, worker('76'), next)).toBeNull();
      const replaced = await storage.issue(scope, worker('76'), { ...next, replace: true });
      expect(replaced).toMatchObject({ state: 'pending', ticketHash: next.ticketHash });
      for (const field of ['userId', 'label', 'actorHandle', 'pinEvents'])
        expect(replaced).not.toHaveProperty(field);
      expect(
        await storage.prove(
          { ...next, revision: row.revision, userId, actorId: scope.actorId, ...window() },
          async () => scope,
        ),
      ).toEqual({ ok: false, code: 'invalid' });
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
      expect(await storage.revoke(userId, first.linkId, first.revision)).toEqual(
        expect.any(String),
      );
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

  it('lets the member run /link again when a browser acceptance was left staged', () =>
    scoped(async () => {
      const scope = destination();
      const first = await storage.issue(scope, worker('83'), ticket());
      if (!first) throw new Error('ticket missing');
      await createConsentModel(db).updateOne(
        { revision: first.revision },
        { $set: { state: 'staged', userId } },
      );
      const again = await storage.issue(scope, worker('84'), ticket());
      expect(again?.state).toBe('pending');
      expect(again?.userId).toBeUndefined();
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
        const query = originalUpdateOne(...args);
        const filter = query.getFilter();
        if (filter.state === 'accepted' && 'expiresAt' in filter) {
          secondSpy.mockRestore();
          return query.pre(async () => {
            releaseFirst();
            await firstAttempt;
          });
        }
        return query;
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
  describe('provider link listing', () => {
    const operator = () => String(new mongoose.Types.ObjectId());
    const row = (
      owner: string,
      state: 'accepted' | 'active' | 'revoked' | 'pending' | 'staged',
      extra: Record<string, unknown> = {},
    ) => ({
      ...destination(),
      actorId: String(100 + Math.floor(Math.random() * 1e9)),
      tenantId,
      linkId: randomUUID(),
      userId: owner,
      revision: randomUUID(),
      ticketHash: hash(randomUUID()),
      issuedBy: '51',
      state,
      expiresAt: new Date(Date.now() + 60000),
      ...extra,
    });
    const insert = (...rows: Array<ReturnType<typeof row>>) =>
      createConsentModel(db).collection.insertMany(rows);

    it('pages the user rows by id with a validated cursor and excludes other users and tenants', () =>
      scoped(async () => {
        const rows = [
          row(userId, 'active'),
          row(userId, 'accepted'),
          row(userId, 'revoked'),
          row(userId, 'active'),
          row(userId, 'active'),
        ];
        await insert(...rows);
        await insert(row(userId, 'pending'), row(operator(), 'active'), {
          ...row(userId, 'active'),
          tenantId: 'other',
        });
        const first = await storage.page(userId, { limit: 2 });
        expect(first.rows.map((item) => item.linkId)).toEqual([rows[0].linkId, rows[1].linkId]);
        expect(first.rows[0]).not.toHaveProperty('_id');
        expect(first.next).toMatch(/^[a-f0-9]{24}$/);
        const second = await storage.page(userId, { after: first.next!, limit: 2 });
        expect(second.rows.map((item) => item.linkId)).toEqual([rows[2].linkId, rows[3].linkId]);
        const last = await storage.page(userId, { after: second.next!, limit: 2 });
        expect(last).toEqual({
          rows: [expect.objectContaining({ linkId: rows[4].linkId })],
          next: null,
        });
        await expect(storage.page(userId, { after: 'bad', limit: 2 })).rejects.toThrow();
      }));

    it('counts stored states and pages only unexpired active rows', () =>
      scoped(async () => {
        const live = [row(userId, 'active'), row(userId, 'active'), row(userId, 'active')];
        await insert(
          ...live,
          row(userId, 'accepted'),
          row(userId, 'revoked'),
          row(userId, 'active', { expiresAt: new Date(Date.now() - 1000) }),
        );
        expect(await storage.tally(userId)).toEqual({ total: 6, active: 3, attention: 1 });
        expect(await storage.tally(operator())).toEqual({ total: 0, active: 0, attention: 0 });
        const first = await storage.live(userId, { limit: 2 });
        expect(first.rows.map((item) => item.linkId)).toEqual([live[0].linkId, live[1].linkId]);
        expect(first.rows[0]).not.toHaveProperty('_id');
        const second = await storage.live(userId, { after: first.next!, limit: 2 });
        expect(second).toEqual({
          rows: [expect.objectContaining({ linkId: live[2].linkId, state: 'active' })],
          next: null,
        });
      }));

    it('revokes exactly the snapshot set, unconfirmed approvals included, and returns the count', () =>
      scoped(async () => {
        const rows = [
          row(userId, 'active'),
          row(userId, 'active'),
          row(userId, 'accepted'),
          row(userId, 'staged'),
        ];
        await insert(...rows, row(userId, 'active', { expiresAt: new Date(Date.now() - 1000) }));
        const snapshot = await storage.revocable(userId, 200);
        const id = expect.stringMatching(/^[a-f0-9]{24}$/);
        expect(snapshot).toEqual([
          { id, revision: rows[0].revision, state: 'active' },
          { id, revision: rows[1].revision, state: 'active' },
          { id, revision: rows[2].revision, state: 'accepted' },
          { id, revision: rows[3].revision, state: 'staged' },
        ]);
        expect(await storage.revocable(userId, 1)).toEqual([snapshot[0]]);
        expect(await storage.revocable(userId, 1, snapshot[0].id)).toEqual([snapshot[1]]);
        await expect(storage.revocable(userId, 1, 'bad')).rejects.toThrow();
        const late = row(userId, 'active');
        await insert(late);
        await createConsentModel(db).updateOne(
          { linkId: rows[1].linkId },
          { $set: { state: 'revoked' } },
        );
        expect(await storage.revokeMany(operator(), snapshot)).toBe(0);
        expect(await storage.revokeMany(userId, snapshot)).toBe(3);
        expect(await storage.revokeMany(userId, [])).toBe(0);
        const states = await createConsentModel(db)
          .find({ userId })
          .select('linkId state revision')
          .lean();
        const byId = new Map(states.map((item) => [item.linkId, item]));
        expect(byId.get(rows[0].linkId)?.state).toBe('revoked');
        expect(byId.get(rows[0].linkId)?.revision).not.toBe(rows[0].revision);
        // Approvals still being saved or awaiting confirmation are revoked with the active links.
        expect(byId.get(rows[2].linkId)?.state).toBe('revoked');
        expect(byId.get(rows[3].linkId)?.state).toBe('revoked');
        expect(byId.get(late.linkId)?.state).toBe('active');
      }));

    it('keeps a consent renewed in place after the snapshot was read', () =>
      scoped(async () => {
        const kept = row(userId, 'active');
        const other = row(userId, 'active');
        await insert(kept, other);
        const snapshot = await storage.revocable(userId, 200);
        // Revoke and renew the same document: same _id, new revision, active again.
        await createConsentModel(db).updateOne(
          { linkId: kept.linkId },
          { $set: { state: 'active', revision: randomUUID() } },
        );
        expect(await storage.revokeMany(userId, snapshot)).toBe(1);
        const renewed = await createConsentModel(db).findOne({ linkId: kept.linkId }).lean();
        expect(renewed?.state).toBe('active');
        const done = await createConsentModel(db).findOne({ linkId: other.linkId }).lean();
        expect(done?.state).toBe('revoked');
      }));

    it('counts and selects active rows past a first page of revoked and expired rows', () =>
      scoped(async () => {
        const history = [
          row(userId, 'revoked'),
          row(userId, 'revoked'),
          row(userId, 'active', { expiresAt: new Date(Date.now() - 1000) }),
        ];
        const live = [row(userId, 'active'), row(userId, 'active')];
        await insert(...history, ...live);
        expect(await storage.tally(userId)).toMatchObject({ total: 5, active: 2 });
        const first = await storage.revocable(userId, 1);
        expect(first.map((item) => item.revision)).toEqual([live[0].revision]);
        const second = await storage.revocable(userId, 1, first[0].id);
        expect(second.map((item) => item.revision)).toEqual([live[1].revision]);
        expect(await storage.revocable(userId, 1, second[0].id)).toEqual([]);
      }));
  });
});
