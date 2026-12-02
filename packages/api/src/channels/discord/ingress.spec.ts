import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import {
  createModels,
  tenantStorage,
  decryptV3,
  createDiscordApplicationLookup,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  createDiscordInboxStorage,
  createDiscordAdmissionLookup,
  createDiscordAckMarker,
  createDiscordConsentStorage,
  createDiscordBindingStorage,
} from '@librechat/data-schemas';
import { createDiscordBrowserConsent } from './browser';
import { createDiscordIngressRuntime } from './ingress';
import { acceptsChannelServiceToken } from '../service';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'ab'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

describe.each(['standalone', 'replica set'])('signed Discord ingress on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const app = express();
  const applicationId = '123';
  const tenantId = 'signed';
  const actor = new mongoose.Types.ObjectId();
  const slack = 's'.repeat(40);
  const discord = 'd'.repeat(40);
  const key = generateKeyPairSync('ed25519');
  const publicKey = key.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex');
  let mongo: MongoMemoryReplSet | MongoMemoryServer;
  let enabled = true;
  let delayReads = false;
  const revision = randomUUID();
  const registrationGeneration = randomUUID();
  const event = (type: number, eventTime = Date.now()) => ({
    application_id: applicationId,
    type,
    guild_id: '456',
    channel_id: '678',
    member: { user: { id: '765' } },
    id: ((BigInt(eventTime) - BigInt(1420070400000)) << BigInt(22)).toString(),
    token: 'synthetic-interaction-token',
    data: { id: '431', name: 'link', type: 1 },
  });
  const envelope = (value: object, timestamp = String(Math.floor(Date.now() / 1000))) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return {
      body: bytes.toString('base64'),
      timestamp,
      signature: sign(
        null,
        Buffer.concat([Buffer.from(timestamp), bytes]),
        key.privateKey,
      ).toString('hex'),
    };
  };
  const submit = (body: ReturnType<typeof envelope>, service = discord, id = applicationId) =>
    request(app)
      .post('/control/' + id + '/interaction')
      .set('Authorization', 'Bearer ' + service)
      .send(body);
  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    db.plugin((schema) => {
      schema.pre(/^(find|count|distinct|update|save)/, async () => {
        if (delayReads) await new Promise((resolve) => setTimeout(resolve, 200));
      });
    });
    createModels(db);
    const applications = createDiscordApplicationStorage(db);
    const guilds = createDiscordGuildStorage(db);
    await tenantStorage.run({ tenantId }, async () => {
      await db.models.User.collection.insertOne({ _id: actor, tenantId });
      const configured = await applications.configure({
        actorId: String(actor),
        applicationId,
        operationId: revision,
        claimTtlMs: 60000,
        credentials: {
          botUserId: '22',
          publicKey,
          encryptedBotToken: 'encrypted',
          encryptedClientSecret: 'encrypted',
        },
      });
      if (!configured.ok) throw new Error(configured.code);
      await applications.saveRegistration({
        applicationId,
        value: {
          generation: registrationGeneration,
          token: randomUUID(),
          revision,
          version: 1,
          status: { state: 'registered' },
          intents: {},
          owned: {
            link: { id: '431', definition: 'test' },
            status: { id: '432', definition: 'test' },
          },
        },
      });
      const installed = await guilds.connect({
        actorId: String(actor),
        applicationId,
        applicationRevision: revision,
        guildId: '456',
        name: 'Guild',
        operationId: randomUUID(),
        claimTtlMs: 60000,
      });
      if (!installed.ok) throw new Error(installed.code);
    });
    const runtime = createDiscordIngressRuntime({
      readSettings: async () => discordChannelConfigSchema.parse({ enabled }),
      serviceToken: () => discord,
      slackToken: () => slack,
      security: createDiscordApplicationLookup(db),
      inbox: createDiscordInboxStorage.bind(null, db),
      admission: createDiscordAdmissionLookup(db),
      markFlushed: createDiscordAckMarker(db),
      credentialKey: () => process.env.CREDS_KEY,
    });
    app.use(express.json());
    app.get('/control/bootstrap', runtime.bootstrap);
    app.post('/control/:applicationId/ack/:eventId', runtime.flushed);
    app.post('/control/:applicationId/interaction', runtime.interaction);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  it('projects only a private label and rejects the wrong account, tenant or stale binding', () =>
    tenantStorage.run({ tenantId }, async () => {
      const guildId = '456';
      const channelId = '657';
      const guild = await createDiscordGuildStorage(db).read(applicationId, guildId);
      if (!guild) throw new Error('test installation missing');
      const bindings = createDiscordBindingStorage(db);
      const consent = createDiscordConsentStorage(db);
      const key = {
        applicationId,
        guildId,
        installationId: guild.installationId,
        externalChannelId: channelId,
      };
      const userId = String(actor);
      const assigned = await bindings.assign({
        ...key,
        agentId: 'private-agent',
        actorId: userId,
        operationId: randomUUID(),
        installationRevision: guild.revision,
        applicationRevision: revision,
      });
      if (!assigned.ok) throw new Error(assigned.code);
      const token = 'a'.repeat(43);
      const ticketHash = createHash('sha256').update(token).digest('hex');
      const issued = await consent.issue(
        {
          applicationId,
          guildId,
          channelId,
          actorId: '765',
          applicationOwner: userId,
          installationOwner: userId,
          installationId: guild.installationId,
          bindingRevision: assigned.revision,
          registrationGeneration,
        },
        { eventId: '876', leaseUntil: new Date(Date.now() + 60000) },
        { ticketHash, expiresAt: new Date(Date.now() + 60000), linkId: randomUUID() },
      );
      if (!issued) throw new Error('expected pending consent');
      let view = true;
      const browser = createDiscordBrowserConsent({
        security: createDiscordApplicationLookup(db),
        admission: createDiscordAdmissionLookup(db),
        bindings,
        consent,
        readSettings: async () => discordChannelConfigSchema.parse({ enabled }),
        canUse: async () => view,
        credentialKey: () => 'ab'.repeat(32),
      });
      const account = { userId, name: 'Owner' };
      const denied = { ok: false, error: { code: 'invalid_ticket' } };
      expect(await tenantStorage.run({ tenantId: 'other' }, () => browser(account, token))).toEqual(
        denied,
      );
      view = false;
      expect(await browser(account, token, issued.revision)).toEqual(denied);
      view = true;
      expect(await browser({ userId, name: 'private@example.test' }, token)).toMatchObject({
        ok: true,
        value: { accountLabel: 'Verification code ' + ticketHash.slice(0, 8).toUpperCase() },
      });
      const accepted = await browser(account, token, issued.revision);
      expect(accepted).toMatchObject({
        ok: true,
        value: { state: 'accepted', accountLabel: 'Owner' },
      });
      expect(JSON.stringify(accepted)).not.toContain(userId);
      expect(JSON.stringify(accepted)).not.toContain('private-agent');
      expect(await browser({ userId: String(new mongoose.Types.ObjectId()) }, token)).toEqual(
        denied,
      );
      await bindings.remove({
        ...key,
        expectedRevision: assigned.revision,
        operationId: randomUUID(),
      });
      expect(await browser(account, token)).toEqual(denied);
    }));

  it('authenticates the dedicated provider before signed ping or command admission', async () => {
    expect(acceptsChannelServiceToken('Bearer ' + discord, slack)).toBe(false);
    const ping = envelope({ application_id: applicationId, type: 1 });
    await submit(ping, slack).expect(401);
    await submit(ping).expect(200, { type: 1 });
    await submit(ping, discord, '999').expect(401);
    await submit(envelope({ type: 1, application_id: '999' })).expect(400);
    await submit({ ...ping, body: Buffer.from('{}').toString('base64') }).expect(401);
    await submit(envelope({ type: 1, application_id: applicationId }, '123')).expect(401);
    enabled = false;
    try {
      await submit(ping).expect(404);
    } finally {
      enabled = true;
    }
  });

  it.each([false, true])(
    'acknowledges within the warm 200 ms Mongo latency budget (bound: %s)',
    async (bound) => {
      const channelId = bound ? '679' : '678';
      if (bound) {
        await tenantStorage.run({ tenantId }, async () => {
          const guild = await createDiscordGuildStorage(db).read(applicationId, '456');
          if (!guild) throw new Error('test installation missing');
          const result = await createDiscordBindingStorage(db).assign({
            applicationId,
            installationId: guild.installationId,
            guildId: '456',
            externalChannelId: channelId,
            agentId: 'agent',
            actorId: String(actor),
            operationId: randomUUID(),
            applicationRevision: revision,
            installationRevision: guild.revision,
          });
          expect(result.ok).toBe(true);
        });
      }
      const send = () => submit(envelope({ ...event(2), channel_id: channelId }));
      await send().expect(200);
      delayReads = true;
      try {
        const start = Date.now();
        await send().expect(200);
        expect(Date.now() - start).toBeLessThan(2200);
      } finally {
        delayReads = false;
        await db.models.DiscordInbox.collection.deleteMany({});
      }
    },
  );

  it('persists only verified guild interactions before an ephemeral acknowledgement and converges on replay', async () => {
    const command = event(2, Date.now() + 1000);
    await submit(envelope({ ...command, data: { ...command.data, id: '999' } })).expect(409);
    const model = db.models.DiscordApplication;
    await tenantStorage.run({ tenantId }, () =>
      model
        .updateOne({ _id: applicationId }, { $set: { 'registration.status.state': 'pending' } })
        .exec(),
    );
    await submit(envelope(command)).expect(409);
    await submit(envelope({ ...command, data: { name: 'status', id: '432', type: 1 } })).expect(
      409,
    );
    await tenantStorage.run({ tenantId }, () =>
      model
        .updateOne({ _id: applicationId }, { $set: { 'registration.status.state': 'registered' } })
        .exec(),
    );
    const message = envelope(command);
    await submit(message)
      .set('X-Tenant-Id', 'wrong')
      .expect(200, { type: 5, data: { flags: 64 } });
    await submit(message).expect(200, { type: 5, data: { flags: 64 } });
    await submit(envelope({ ...command, data: { ...command.data, name: 'status' } })).expect(409);
    await submit(envelope({ ...event(2), guild_id: '999' })).expect(409);
    await submit(envelope({ ...event(2), data: { type: 1, name: 'ask' } })).expect(400);
    const rows = await db.models.DiscordInbox.collection.find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].tenantId).toBe(tenantId);
    expect(JSON.stringify(rows)).not.toContain(command.token);
    expect(JSON.parse(decryptV3(rows[0].encryptedPayload))).toMatchObject({
      command: 'link',
      commandId: '431',
      registrationGeneration,
      token: command.token,
      bindingRevision: null,
      applicationRevision: revision,
    });
  });

  it('admits a Confirm button click whose data.id is the integer component id Discord sends', async () => {
    const click = {
      ...event(3, Date.now() + 2000),
      data: { component_type: 2, id: 2, custom_id: 'c'.repeat(43) },
    };
    await submit(envelope(click)).expect(200, { type: 5, data: { flags: 64 } });
    const row = await db.models.DiscordInbox.collection.findOne({ eventId: click.id });
    expect(JSON.parse(decryptV3(row?.encryptedPayload))).toMatchObject({
      command: 'confirm',
      reference: click.data.custom_id,
    });
  });
});
