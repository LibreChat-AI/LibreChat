import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApplicationModel } from '~/models/discord/application';
import { createDiscordInstallModel } from '~/models/discord/flow';
import { createDiscordProofModel } from '~/models/discord/proof';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createDiscordApplicationStorage } from './application';
import { createBindingModel } from '~/models/discord/binding';
import { createConsentModel } from '~/models/discord/consent';
import { createDiscordApplicationRemoval } from './removal';
import { createGuildModel } from '~/models/discord/guild';
import { createDiscordEffectStorage } from './effects';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

const tenantId = 'acme';
const db = new mongoose.Mongoose();
let server: MongoMemoryServer;
const owner = new mongoose.Types.ObjectId();
const raw = () => ({
  applications: createApplicationModel(db).collection,
  guilds: createGuildModel(db).collection,
  bindings: createBindingModel(db).collection,
  consents: createConsentModel(db).collection,
  flows: createDiscordInstallModel(db).collection,
  proofs: createDiscordProofModel(db).collection,
  inbox: createDiscordInboxModel(db).collection,
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await db.connect(server.getUri(), { autoIndex: false });
  createModels(db);
  await db.models.User.collection.insertOne({ _id: owner, tenantId });
}, 60000);

afterAll(async () => {
  await db.disconnect();
  await server?.stop();
});

/** One application with a server, a channel, a member link, an open attempt and a queued prompt. */
async function seed(applicationId: string, at = new Date(Date.now() - 1000)) {
  const revision = randomUUID();
  const generation = randomUUID();
  const installationId = randomUUID();
  const { applications, guilds, bindings, consents, flows, proofs, inbox } = raw();
  const id = (value: string) => value as unknown as mongoose.mongo.ObjectId;
  await applications.insertOne({
    _id: id(applicationId),
    tenantId,
    revision,
    generation,
    createdBy: String(owner),
    botUserId: '22',
    credentialEpoch: 0,
  });
  await guilds.insertOne({ _id: id(installationId), tenantId, applicationId, generation });
  for (const rows of [bindings, consents]) {
    await rows.insertOne({ tenantId, applicationId, installationId });
  }
  for (const rows of [flows, proofs]) {
    await rows.insertOne({ tenantId, applicationId, createdAt: at });
  }
  await inbox.insertOne({ tenantId, applicationId, encryptedPayload: 'sealed', createdAt: at });
  return revision;
}

it('removes an application with everything it authorized, at the revision the manager saw', () =>
  tenantStorage.run({ tenantId }, async () => {
    const kept = await seed('11');
    const revision = await seed('10');
    const remove = createDiscordApplicationRemoval(db);

    await expect(remove('10', randomUUID())).resolves.toEqual({
      ok: false,
      code: 'application_changed',
    });
    // An interrupted removal keeps the application under a new revision: a write at the one the
    // manager saw no longer lands, and trying again at the new one finishes the removal.
    jest
      .spyOn(createDiscordProofModel(db), 'deleteMany')
      .mockRejectedValueOnce(new Error('offline'));
    await expect(remove('10', revision)).rejects.toThrow('offline');
    const left = await raw().applications.findOne({ _id: '10' as never });
    expect(left?.revision).not.toBe(revision);
    await expect(remove('10', revision)).resolves.toEqual({
      ok: false,
      code: 'application_changed',
    });
    // Nor does a configure by a manager who read the application while it was being removed.
    await expect(
      createDiscordApplicationStorage(db).configure({
        applicationId: '10',
        actorId: String(owner),
        expectedRevision: left?.revision,
        operationId: randomUUID(),
        claimTtlMs: 60000,
        credentials: {
          botUserId: '22',
          publicKey: 'ab'.repeat(32),
          encryptedBotToken: 'encrypted-bot',
          encryptedClientSecret: 'encrypted-client',
        },
      }),
    ).resolves.toEqual({ ok: false, code: 'changed' });
    await expect(remove('10', left?.revision)).resolves.toEqual({ ok: true });

    const { applications, inbox, ...owned } = raw();
    for (const rows of Object.values(owned)) {
      await expect(rows.countDocuments({ applicationId: '10' })).resolves.toBe(0);
    }
    await expect(applications.countDocuments({ _id: '10' as never })).resolves.toBe(0);
    await expect(applications.findOne({ _id: '11' as never })).resolves.toMatchObject({
      revision: kept,
    });
    const payloads = await inbox.find({}).sort({ applicationId: 1 }).toArray();
    expect(payloads.map((row) => [row.applicationId, row.encryptedPayload])).toEqual([
      ['10', undefined],
      ['11', 'sealed'],
    ]);
  }));

it('leaves a later registration of the id to a removal that resumes after another one finished', () =>
  tenantStorage.run({ tenantId }, async () => {
    const revision = await seed('12');
    const remove = createDiscordApplicationRemoval(db);
    const flows = createDiscordInstallModel(db);
    const original = flows.deleteMany.bind(flows);
    // The first removal pauses after its fence; a second manager removes the application at the
    // fenced revision and the id is registered again before the first one resumes.
    jest.spyOn(flows, 'deleteMany').mockImplementationOnce(((filter: object) =>
      (async () => {
        const fenced = await raw().applications.findOne({ _id: '12' as never });
        await expect(remove('12', fenced?.revision)).resolves.toEqual({ ok: true });
        await seed('12', new Date(Date.now() + 1000));
        return original(filter);
      })()) as unknown as typeof flows.deleteMany);

    await expect(remove('12', revision)).resolves.toEqual({
      ok: false,
      code: 'application_changed',
    });
    const { applications, flows: open, proofs, inbox } = raw();
    await expect(applications.countDocuments({ _id: '12' as never })).resolves.toBe(1);
    await expect(open.countDocuments({ applicationId: '12' })).resolves.toBe(1);
    await expect(proofs.countDocuments({ applicationId: '12' })).resolves.toBe(1);
    await expect(
      inbox.countDocuments({ applicationId: '12', encryptedPayload: 'sealed' }),
    ).resolves.toBe(1);
  }));

it('removes the servers of an application stored before generations were', () =>
  tenantStorage.run({ tenantId }, async () => {
    const revision = await seed('14');
    const { applications, guilds, bindings } = raw();
    await applications.updateOne({ _id: '14' as never }, { $unset: { generation: '' } });
    await guilds.updateMany({ applicationId: '14' }, { $set: { generation: revision } });
    await expect(createDiscordApplicationRemoval(db)('14', revision)).resolves.toEqual({
      ok: true,
    });
    await expect(guilds.countDocuments({ applicationId: '14' })).resolves.toBe(0);
    await expect(bindings.countDocuments({ applicationId: '14' })).resolves.toBe(0);
  }));

it('keeps a worker that claimed a prompt from answering after the removal', () =>
  tenantStorage.run({ tenantId }, async () => {
    const revision = await seed('15');
    const lease = { applicationId: '15', eventId: '99', leaseId: randomUUID() };
    const later = new Date(Date.now() + 60_000);
    await raw().inbox.insertOne({
      tenantId,
      ...lease,
      state: 'processing',
      encryptedPayload: 'sealed',
      leaseUntil: later,
      expiresAt: later,
      createdAt: new Date(Date.now() - 1000),
    });
    await expect(createDiscordApplicationRemoval(db)('15', revision)).resolves.toEqual({
      ok: true,
    });
    const reply = 'v3:' + 'ab'.repeat(16) + ':cd';
    await expect(createDiscordEffectStorage(db).prepare(lease, reply)).resolves.toBe(false);
    const row = await raw().inbox.findOne({ applicationId: '15', eventId: '99' });
    expect(row?.encryptedReply).toBeUndefined();
    expect(row?.encryptedPayload).toBeUndefined();
  }));

it('erases a prompt admitted after the removal started', () =>
  tenantStorage.run({ tenantId }, async () => {
    const revision = await seed('16');
    const proofs = createDiscordProofModel(db);
    const original = proofs.deleteMany.bind(proofs);
    // Ingress admitted this prompt before the removal began and stores it during the sweep.
    jest.spyOn(proofs, 'deleteMany').mockImplementationOnce(((filter: object) =>
      (async () => {
        const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
        await pause();
        await raw().inbox.insertOne({
          tenantId,
          applicationId: '16',
          eventId: '98',
          state: 'queued',
          encryptedPayload: 'late',
          createdAt: new Date(),
        });
        await pause();
        return original(filter);
      })()) as unknown as typeof proofs.deleteMany);
    await expect(createDiscordApplicationRemoval(db)('16', revision)).resolves.toEqual({
      ok: true,
    });
    await expect(
      raw().inbox.findOne({ applicationId: '16', eventId: '98' }),
    ).resolves.toMatchObject({
      state: 'expired',
    });
    await expect(
      raw().inbox.countDocuments({ applicationId: '16', encryptedPayload: { $exists: true } }),
    ).resolves.toBe(0);
  }));
