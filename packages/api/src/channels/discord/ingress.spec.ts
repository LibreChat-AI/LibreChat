import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import {
  discordChannelConfigSchema,
  PermissionBits,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  tenantStorage,
  createDiscordApplicationLookup,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  createDiscordInboxStorage,
  createDiscordAdmissionLookup,
  createDiscordAckMarker,
  createDiscordConsentStorage,
  createDiscordBindingStorage,
} from '@librechat/data-schemas';
import { createDiscordCommandAuthority, createDiscordAskSender } from './commandAuthority';
import { createDiscordBrowserConsent, createDiscordConsentScope } from './browser';
import { createDiscordCommandService, discordConsentReference } from './commands';
import { createDiscordDeploymentKeys, discordInboxScope } from './keys';
import { normalizeDiscordInteraction } from './normalize';
import { encryptCredential } from '~/crypto/credentials';
import { createDiscordProviderFactory } from './runtime';
import { createDiscordPersonalLinks } from './personal';
import { createDiscordIngressRuntime } from './ingress';
import { acceptsChannelServiceToken } from '../service';
import { createDiscordAgentAccess } from './execution';
import { createDiscordComponents } from './component';
import { manifestVersion } from './manifest';
import copy from './locales/en.json';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'ab'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

const components = createDiscordComponents(createDiscordDeploymentKeys(process.env));
const policy = (mode: 'oauth' | 'modal_pin') => async () => ({
  ticketLifetimeMs: 60000,
  linkLifetimeMs: 600000,
  mode,
  pinAttempts: 5,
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
  let mode: 'oauth' | 'modal_pin' = 'oauth';
  /** Answer time for a test about the reply itself, so a slow machine does not defer it. */
  let answerMs: number | undefined;
  const askPhase = new AsyncLocalStorage<'sender'>();
  let simulatedRttMs = 0;
  let fastDelay = 0;
  let onFinish: ((stage: 'before' | 'after') => Promise<void>) | undefined;
  let onFast: (() => Promise<void>) | undefined;
  let clockBase = 0;
  let virtualElapsedMs = 0;
  let waveCount = 0;
  let openWave: Promise<void> | null = null;
  const sender = jest.fn();
  const info = jest.fn<void, [string, Record<string, string | number>?]>();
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
        if (simulatedRttMs > 0) {
          if (askPhase.getStore() === 'sender') {
            await new Promise((resolve) => setTimeout(resolve, simulatedRttMs));
            return;
          }
          if (!openWave) {
            waveCount++;
            openWave = new Promise<void>((resolve) => {
              setTimeout(() => {
                openWave = null;
                virtualElapsedMs += simulatedRttMs;
                resolve();
              }, 15);
            });
          }
          await openWave;
          return;
        }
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
          encryptedBotToken: await encryptCredential('test-bot-token'),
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
          version: manifestVersion,
          status: { state: 'registered' },
          intents: {},
          owned: {
            link: { id: '431', definition: 'test' },
            status: { id: '432', definition: 'test' },
            ask: { id: '433', definition: 'test' },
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
    const fast = createDiscordCommandService({
      consent: createDiscordConsentStorage(db),
      current: createDiscordCommandAuthority({
        security: createDiscordApplicationLookup(db),
        admission: createDiscordAdmissionLookup(db),
        bindings: createDiscordBindingStorage(db),
      }),
      canUse: async () => true,
      settings: policy('oauth'),
      key: Buffer.alloc(32, 1),
      webBase: 'https://app.example.test',
      components,
    });
    const runtime = createDiscordIngressRuntime({
      channels: { normalize: normalizeDiscordInteraction },
      sender,
      fast: async (interaction, fence) => {
        await onFast?.();
        return fast(interaction, fence);
      },
      now: () => (simulatedRttMs > 0 ? clockBase + virtualElapsedMs : Date.now() + fastDelay),
      readSettings: async () => {
        const settings = discordChannelConfigSchema.parse({
          enabled,
          linking: { mode },
          // One member sends every command here and no worker drains them.
          inbox: { maxPendingPerActor: 20 },
        });
        if (answerMs !== undefined) settings.ingress.interactionTimeoutMs = answerMs;
        return settings;
      },
      serviceToken: () => discord,
      slackToken: () => slack,
      security: createDiscordApplicationLookup(db),
      inbox: (...args) => {
        const storage = createDiscordInboxStorage(db, ...args);
        return {
          ...storage,
          finishDirect: async (...args) => {
            await onFinish?.('before');
            const result = await storage.finishDirect(...args);
            await onFinish?.('after');
            return result;
          },
        };
      },
      admission: createDiscordAdmissionLookup(db),
      markFlushed: createDiscordAckMarker(db),
      keys: createDiscordDeploymentKeys(process.env),
      logger: { info },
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
  afterEach(() => {
    answerMs = undefined;
  });

  /**
   * Runs requests against a database whose every round trip takes `rttMs` on a clock of its
   * own, so a time budget is compared with the number of trips, not with the machine's speed.
   */
  const simulateRtt = (rttMs: number) => {
    clockBase = Date.now();
    virtualElapsedMs = 0;
    waveCount = 0;
    openWave = null;
    simulatedRttMs = rttMs;
  };
  const stopSimulation = () => {
    simulatedRttMs = 0;
    openWave = null;
  };

  it('returns private status and link replies directly and stores no webhook token or worker job', async () => {
    answerMs = 60_000;
    const channelId = '881';
    const guild = await tenantStorage.run({ tenantId }, () =>
      createDiscordGuildStorage(db).read(applicationId, '456'),
    );
    if (!guild) throw new Error('Expected test installation');
    const bound = await tenantStorage.run({ tenantId }, () =>
      createDiscordBindingStorage(db).assign({
        applicationId,
        installationId: guild.installationId,
        guildId: '456',
        externalChannelId: channelId,
        agentId: 'agent',
        actorId: String(actor),
        channelName: 'direct',
        operationId: randomUUID(),
        installationRevision: guild.revision,
        applicationRevision: revision,
      }),
    );
    expect(bound.ok).toBe(true);
    for (const [name, id, offset] of [
      ['status', '432', 0],
      ['link', '431', -5000],
      ['link', '431', 5000],
    ]) {
      const interaction = { ...event(2), channel_id: channelId, data: { name, id, type: 1 } };
      const signed = envelope(interaction);
      const send = () => submit(signed).set('X-Discord-Direct', '1').expect(200);
      // API time may lag the database by more than the entire direct-response budget.
      fastDelay = Number(offset);
      const [response, simultaneous] = await Promise.all([send(), send()]).finally(() => {
        fastDelay = 0;
      });
      expect(simultaneous.body).toEqual(response.body);
      expect(response.body).toMatchObject({
        type: 4,
        data: { flags: 64, allowed_mentions: { parse: [] } },
      });
      if (name === 'link')
        expect(response.body.data.components[0].components[0].url).toMatch(
          /^https:\/\/app\.example\.test\/channels\/link#discord\./,
        );
      if (name === 'status') expect(response.body.data.content).toBe(copy.notLinked);
      const replay = await send();
      expect(replay.body).toEqual(response.body);
      const row = await db.connection
        .collection('discordinboxes')
        .findOne({ applicationId, eventId: interaction.id });
      expect(row).toMatchObject({ state: 'completed', direct: true });
      expect(row).not.toHaveProperty('encryptedPayload');
      await submit(signed)
        .expect(200)
        .expect((res) => expect(res.body.type).toBe(5));
      const prepared = await db.connection
        .collection('discordinboxes')
        .findOne({ applicationId, eventId: interaction.id });
      expect(prepared).toMatchObject({ state: 'reply', encryptedReply: row?.encryptedReply });
      expect(prepared?.encryptedPayload).toMatch(/^v4:/);
    }
  });

  it.each(['before', 'after'] as const)(
    'settles once when persistence stalls %s the direct commit',
    async (stage) => {
      let release!: () => void;
      const stall = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slow = jest.fn(async (phase) => {
        if (phase === stage) await stall;
      });
      onFinish = slow;
      try {
        const interaction = { ...event(2), data: { name: 'status', id: '432', type: 1 } };
        const response = await submit(envelope(interaction))
          .set('X-Discord-Direct', '1')
          .expect(200);
        expect(slow).toHaveBeenCalledWith(stage);
        expect(response.body.type).toBe(stage === 'before' ? 5 : 4);
        const row = await db.connection
          .collection('discordinboxes')
          .findOne({ applicationId, eventId: interaction.id });
        expect(row?.state).toBe(stage === 'before' ? 'queued' : 'completed');
        if (stage === 'after') expect(row).not.toHaveProperty('encryptedPayload');
      } finally {
        release();
        onFinish = undefined;
      }
    },
  );

  it('returns a deferred receipt when direct execution exhausts its budget', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = jest.fn(() => {
      fastDelay = 10_000;
      return pending;
    });
    fastDelay = -5000;
    onFast = entered;
    try {
      const interaction = { ...event(2), data: { name: 'status', id: '432', type: 1 } };
      const response = await submit(envelope(interaction)).set('X-Discord-Direct', '1').expect(200);
      expect(entered).toHaveBeenCalledTimes(1);
      expect(response.body).toMatchObject({ type: 5, data: { flags: 64 } });
      const row = await db.connection
        .collection('discordinboxes')
        .findOne({ applicationId, eventId: interaction.id });
      expect(row?.state).toBe('queued');
      expect(row?.encryptedPayload).toMatch(/^v4:/);
      expect(row?.ackDeadline.getTime()).toBeGreaterThan(Date.now());
      const fallback = discordChannelConfigSchema.parse({}).inbox.receiptFallbackMs;
      expect(row?.ackDeadline.getTime() - row?.replyReadyAt.getTime()).toBe(3000 - fallback);
    } finally {
      release();
      fastDelay = 0;
      onFast = undefined;
    }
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
        channelName: 'private-channel',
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
        consent,
        pin: components.pin,
        readSettings: async () => discordChannelConfigSchema.parse({ enabled }),
        scope: createDiscordConsentScope({
          security: createDiscordApplicationLookup(db),
          admission: createDiscordAdmissionLookup(db),
          bindings,
          guilds: createDiscordGuildStorage(db),
          canUse: async () => view,
        }),
      });
      const account = { userId, name: 'Owner' };
      const denied = { ok: false, error: { code: 'invalid_ticket' } };
      expect(
        await tenantStorage.run({ tenantId: 'other' }, () => browser.preview(account, token)),
      ).toEqual(denied);
      view = false;
      expect(await browser.preview(account, token)).toEqual(denied);
      expect(await browser.accept(account, token, issued.revision)).toEqual(denied);
      view = true;
      const preview = await browser.preview({ userId, name: 'private@example.test' }, token);
      expect(preview).toEqual({
        ok: true,
        value: {
          provider: 'discord',
          state: 'pending',
          revision: issued.revision,
          expiresAtMs: issued.expiresAt.getTime(),
          accountLabel: 'Verification code ' + ticketHash.slice(0, 8).toUpperCase(),
          scopeType: 'channel',
          authMode: 'oauth',
          workspaceName: 'Guild',
          channelName: 'private-channel',
        },
      });
      const accepted = await browser.accept(account, token, issued.revision);
      expect(accepted).toMatchObject({
        ok: true,
        value: { ticketHash, applicationId, view: { state: 'accepted', accountLabel: 'Owner' } },
      });
      if (!accepted.ok) throw new Error('expected accepted consent');
      expect(JSON.stringify(accepted.value.view)).not.toContain(userId);
      expect(JSON.stringify(accepted.value.view)).not.toContain('private-agent');
      expect(
        await browser.preview({ userId: String(new mongoose.Types.ObjectId()) }, token),
      ).toEqual(denied);
      await bindings.remove({
        ...key,
        expectedRevision: assigned.revision,
        operationId: randomUUID(),
      });
      expect(await browser.preview(account, token)).toEqual(denied);
    }));

  it('lists only visible destination names and makes /status unlinked after revision-fenced self-revoke', () =>
    tenantStorage.run({ tenantId }, async () => {
      const guildId = '456',
        channelId = '655',
        actorId = '764',
        userId = String(actor);
      const guilds = createDiscordGuildStorage(db);
      const guild = await guilds.read(applicationId, guildId);
      if (!guild) throw new Error('test guild unavailable');
      const bindings = createDiscordBindingStorage(db);
      const consent = createDiscordConsentStorage(db);
      const key = {
        applicationId,
        guildId,
        installationId: guild.installationId,
        externalChannelId: channelId,
      };
      const bound = await bindings.assign({
        ...key,
        agentId: 'agent',
        actorId: userId,
        operationId: randomUUID(),
        applicationRevision: revision,
        installationRevision: guild.revision,
      });
      if (!bound.ok) throw new Error(bound.code);
      const destination = {
        applicationId,
        guildId,
        channelId,
        actorId,
        installationId: guild.installationId,
        bindingRevision: bound.revision,
        registrationGeneration,
        applicationOwner: userId,
        installationOwner: userId,
      };
      const issued = await consent.issue(
        destination,
        { eventId: '951', leaseUntil: new Date(Date.now() + 60000) },
        {
          linkId: randomUUID(),
          ticketHash: createHash('sha256').update('personal-ticket').digest('hex'),
          expiresAt: new Date(Date.now() + 60000),
        },
      );
      if (!issued) throw new Error('expected issued consent');
      const accepted = await consent.accept(
        { ticketHash: issued.ticketHash, revision: issued.revision, userId, label: 'Owner' },
        async () => true,
      );
      if (!accepted) throw new Error('expected accepted consent');
      const fence = {
        applicationId,
        eventId: '952',
        leaseId: randomUUID(),
        leaseUntil: new Date(Date.now() + 60000),
        expiresAt: new Date(Date.now() + 60000),
        encryptedPayload: 'fixture',
        attempts: 0,
        stage: 'processing' as const,
      };
      const proved = await consent.prove(
        {
          ticketHash: accepted.ticketHash,
          revision: accepted.revision,
          userId,
          actorId,
          expiresAt: fence.expiresAt,
          leaseUntil: fence.leaseUntil,
        },
        async () => destination,
      );
      expect(proved.ok).toBe(true);
      const status = createDiscordCommandService({
        consent,
        current: async () => ({ destination, agentId: 'agent' }),
        canUse: async () => true,
        settings: policy('oauth'),
        components,
        key: Buffer.alloc(32),
        webBase: 'https://chat.example',
      });
      const command = {
        ...destination,
        command: 'status' as const,
        token: 'fixture',
        applicationRevision: revision,
        installationRevision: guild.revision,
        eventId: '953',
      };
      expect((await status(command, fence)).content).toBe('Linked here. Try /ask.');
      const payloads: Record<string, unknown> = {
        '/applications/@me': {
          id: applicationId,
          name: 'Bot',
          bot: { id: '22', bot: true },
          verify_key: publicKey,
          bot_require_code_grant: true,
        },
        '/users/@me': { id: '22', bot: true },
        ['/channels/' + channelId]: { id: channelId, guild_id: guildId, type: 0, name: 'support' },
        ['/guilds/' + guildId]: {
          id: guildId,
          name: 'Guild',
          owner_id: '99',
          roles: [{ id: guildId, permissions: '1024' }],
        },
        ['/guilds/' + guildId + '/members/' + actorId]: { roles: [] },
      };
      const applications = createDiscordApplicationStorage(db);
      const keys = createDiscordDeploymentKeys(process.env);
      const open = jest.fn(keys.open);
      const personal = createDiscordPersonalLinks({
        bindings,
        consent,
        guilds,
        applications,
        canUse: async () => true,
        keys: { open },
        readSettings: async () => discordChannelConfigSchema.parse({ enabled: true }),
        provider: createDiscordProviderFactory({
          fetch: async (url) =>
            Response.json(payloads[new URL(url).pathname.replace('/api/v10', '')] ?? {}),
        }),
      });
      const visible = (await personal.list(userId)).find(
        (x) => x.linkId === 'discord.' + issued.linkId,
      );
      expect(open).toHaveBeenCalledTimes(1);
      expect(visible).toMatchObject({
        state: 'active',
        destination: { guild: 'Guild', channel: 'support' },
      });
      if (!visible) throw new Error('missing personal row');
      expect(await personal.list(String(new mongoose.Types.ObjectId()))).toEqual([]);
      const outage = jest.spyOn(bindings, 'read').mockRejectedValue(new Error('storage offline'));
      try {
        await expect(personal.list(userId)).rejects.toThrow('storage offline');
      } finally {
        outage.mockRestore();
      }
      const loadRows = consent.personal.bind(consent);
      const reread = jest
        .spyOn(consent, 'personal')
        .mockImplementationOnce(loadRows)
        .mockImplementationOnce(async (id) =>
          (await loadRows(id)).map((row) =>
            row.linkId === issued.linkId ? { ...row, state: 'revoked' } : row,
          ),
        );
      try {
        expect((await personal.list(userId)).find((row) => row.linkId === visible.linkId)).toEqual({
          provider: 'discord',
          linkId: visible.linkId,
          revision: visible.revision,
          state: 'revoked',
        });
      } finally {
        reread.mockRestore();
      }
      const credentials = await applications.credentials(applicationId);
      if (!credentials) throw new Error('test application unavailable');
      const broken = jest
        .spyOn(applications, 'credentials')
        .mockResolvedValue({ ...credentials, encryptedBotToken: 'v3:invalid' });
      try {
        expect(await personal.list(userId)).toEqual(
          expect.arrayContaining([
            {
              provider: 'discord',
              linkId: visible.linkId,
              revision: visible.revision,
              state: 'unavailable',
            },
          ]),
        );
      } finally {
        broken.mockRestore();
      }
      payloads['/guilds/' + guildId] = {
        id: guildId,
        name: 'Guild',
        owner_id: '99',
        roles: [{ id: guildId, permissions: '0' }],
      };
      const hidden = (await personal.list(userId)).find((x) => x.linkId === visible.linkId);
      expect(hidden).toEqual({
        provider: 'discord',
        state: 'unavailable',
        linkId: visible.linkId,
        revision: visible.revision,
      });
      expect((await personal.revoke(userId, visible.linkId, issued.revision)).ok).toBe(false);
      expect((await personal.revoke(userId, visible.linkId, visible.revision)).ok).toBe(true);
      expect((await status(command, fence)).content).toBe(
        'No usable link here. Run /link in this channel.',
      );
    }));

  describe('/link with the browser identity proof', () => {
    const userId = String(actor);
    const channelId = '653';
    const actorId = '762';
    let next = 970;
    const setup = async () => {
      const guild = await createDiscordGuildStorage(db).read(applicationId, '456');
      if (!guild) throw new Error('test guild unavailable');
      const bindings = createDiscordBindingStorage(db);
      const consent = createDiscordConsentStorage(db);
      const slot = {
        applicationId,
        guildId: '456',
        installationId: guild.installationId,
        externalChannelId: channelId,
      };
      let bindingRevision = await bindings.revision(slot);
      if (!bindingRevision) {
        const bound = await bindings.assign({
          ...slot,
          agentId: 'agent',
          actorId: userId,
          operationId: randomUUID(),
          applicationRevision: revision,
          installationRevision: guild.revision,
        });
        if (!bound.ok) throw new Error(bound.code);
        bindingRevision = bound.revision;
      }
      const destination = {
        applicationId,
        guildId: '456',
        channelId,
        actorId,
        installationId: guild.installationId,
        bindingRevision,
        registrationGeneration,
        applicationOwner: userId,
        installationOwner: userId,
      };
      const key = Buffer.alloc(32, 7);
      const knobs = { mode: 'oauth' as 'oauth' | 'modal_pin', allowed: true, skewMs: 0 };
      const service = createDiscordCommandService({
        consent,
        // The victim's row for every event, so only the signed reference stops another member.
        current: async () => ({ destination, agentId: 'agent' }),
        canUse: async () => knobs.allowed,
        settings: async () => policy(knobs.mode)(),
        components,
        key,
        webBase: 'https://chat.example',
        now: () => Date.now() + knobs.skewMs,
      });
      const run = (
        command: 'link' | 'confirm' | 'status',
        extra: {
          actorHandle?: string;
          reference?: string;
          pin?: string;
          actorId?: string;
          eventId?: string;
        } = {},
      ) => {
        const eventId = extra.eventId ?? String(++next);
        const fence = {
          applicationId,
          eventId,
          leaseId: randomUUID(),
          leaseUntil: new Date(Date.now() + 60000),
          expiresAt: new Date(Date.now() + 60000),
          encryptedPayload: 'fixture',
          attempts: 0,
          stage: 'processing' as const,
        };
        return service(
          {
            ...destination,
            ...extra,
            command,
            token: 'fixture',
            applicationRevision: revision,
            installationRevision: guild.revision,
            eventId,
          },
          fence,
        );
      };
      const ticket = (reply: Awaited<ReturnType<typeof run>>) => {
        const button = reply.components?.[0]?.components?.[0];
        const url = new URL(button?.url ?? 'invalid:');
        return url.hash.slice('#discord.'.length);
      };
      const row = () =>
        db.models.DiscordConsent.findOne({ channelId }).lean<{
          state: string;
          revision: string;
          userId?: string;
          actorHandle?: string;
        }>();
      return { consent, destination, key, knobs, run, ticket, row };
    };

    it('replies with one link button and replaces an accepted ticket whose proof never finished', () =>
      tenantStorage.run({ tenantId }, async () => {
        const { consent, destination, run, ticket, row } = await setup();
        const first = await run('link', { actorHandle: 'sam_01' });
        expect(first).toEqual({
          content: copy.start,
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 5, label: 'Link with LibreChat', url: expect.any(String) },
              ],
            },
          ],
        });
        expect(JSON.stringify(first)).not.toMatch(/Confirm|run \/link here/);
        const token = ticket(first);
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect((await row())?.actorHandle).toBe('sam_01');
        const issued = await row();
        if (!issued) throw new Error('missing ticket');
        const accepted = await consent.accept(
          {
            ticketHash: createHash('sha256').update(token).digest('hex'),
            revision: issued.revision,
            userId,
            label: 'Owner',
          },
          async () => true,
        );
        if (!accepted) throw new Error('expected accepted consent');
        const second = await run('link');
        const replaced = await row();
        expect(ticket(second)).not.toBe(token);
        expect(replaced).toMatchObject({ state: 'pending' });
        expect(replaced?.userId).toBeUndefined();
        expect(replaced?.actorHandle).toBeUndefined();
        const proof = {
          ticketHash: accepted.ticketHash,
          revision: accepted.revision,
          userId,
          actorId,
          expiresAt: new Date(Date.now() + 60000),
          leaseUntil: new Date(Date.now() + 60000),
        };
        expect(await consent.prove(proof, async () => destination)).toEqual({
          ok: false,
          code: 'invalid',
        });
        expect((await row())?.state).toBe('pending');
      }));

    it.each(['Sam', 'sam smith', 's'.repeat(33), undefined])(
      'stores no Discord handle for %p',
      (actorHandle) =>
        tenantStorage.run({ tenantId }, async () => {
          const { run, row } = await setup();
          await run('link', { actorHandle });
          expect((await row())?.actorHandle).toBeUndefined();
        }),
    );

    it('red team: the removed Confirm account button never activates an accepted ticket', () =>
      tenantStorage.run({ tenantId }, async () => {
        const { consent, key, run, ticket, row } = await setup();
        const token = ticket(await run('link'));
        const ticketHash = createHash('sha256').update(token).digest('hex');
        const issued = await row();
        if (!issued) throw new Error('missing ticket');
        // The phase 1 component: a 43-character custom_id the old reply carried.
        const reference = discordConsentReference(key, 'button', ticketHash);
        expect(reference).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const accepted = await consent.accept(
          {
            ticketHash,
            revision: issued.revision,
            userId,
            label: 'Owner',
            confirmationHash: createHash('sha256').update(reference).digest('hex'),
          },
          async () => true,
        );
        if (!accepted) throw new Error('expected accepted consent');
        expect(await run('confirm', { reference })).toEqual({ content: copy.expired });
        expect(await row()).toMatchObject({ state: 'accepted', revision: accepted.revision });
      }));

    describe('in modal_pin mode', () => {
      const member = { applicationId, guildId: '456', channelId, actorId };
      type Setup = Awaited<ReturnType<typeof setup>>;
      type Reply = Awaited<ReturnType<Setup['run']>>;
      const buttons = (reply: Reply) => reply.components?.[0]?.components ?? [];
      /** What pressing "2. Enter code" opens: the modal id the submit carries back. */
      const reference = (reply: Reply) => {
        const opened = components.open(buttons(reply).slice(-1)[0]?.custom_id, member, Date.now());
        if (opened.type !== 9) throw new Error('expected the code modal');
        return opened.data.custom_id;
      };
      /** Runs `/link`, accepts it as the browser user and returns the code that browser sees. */
      const approve = async (s: Setup) => {
        const reply = await s.run('link', { actorHandle: 'sam_01' });
        const token = s.ticket(reply);
        const issued = await s.row();
        if (!issued) throw new Error('missing ticket');
        const accepted = await s.consent.accept(
          {
            ticketHash: createHash('sha256').update(token).digest('hex'),
            revision: issued.revision,
            userId,
            label: 'Owner',
          },
          async () => true,
        );
        if (!accepted?.acceptedFrom) throw new Error('expected accepted consent');
        const pin = components.pin(accepted.ticketHash, accepted.acceptedFrom, userId);
        return { reply, token, accepted, pin, reference: reference(reply) };
      };
      const attempts = () =>
        db.models.DiscordConsent.findOne({ channelId })
          .lean<{ pinEvents?: string[] }>()
          .then((value) => value?.pinEvents?.length);
      const modal = async () => {
        const s = await setup();
        s.knobs.mode = 'modal_pin';
        return s;
      };
      beforeEach(() => db.models.DiscordConsent.deleteMany({ channelId }));

      it('replies with both steps and, once accepted, only the code step for the same ticket', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { reply, token, accepted } = await approve(s);
          expect(reply).toEqual({
            content: copy.startPin,
            components: [
              {
                type: 1,
                components: [
                  { type: 2, style: 5, label: copy.openStep, url: expect.any(String) },
                  {
                    type: 2,
                    style: 1,
                    label: copy.codeStep,
                    custom_id: expect.stringMatching(/^lc1:pin:/),
                  },
                ],
              },
            ],
          });
          expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
          const again = await s.run('link');
          expect(again).toEqual({
            content: copy.enterCode,
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 1,
                    label: copy.codeStep,
                    custom_id: expect.stringMatching(/^lc1:pin:/),
                  },
                ],
              },
            ],
          });
          expect(await s.row()).toMatchObject({
            state: 'accepted',
            revision: accepted.revision,
            ticketHash: accepted.ticketHash,
          });
        }));

      it('activates when the member who ran /link types the code the browser showed', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { pin, reference } = await approve(s);
          expect(await s.run('confirm', { reference, pin: ' ' + pin.toLowerCase() })).toEqual({
            content: copy.linked,
          });
          expect(await s.row()).toMatchObject({ state: 'active', userId });
          expect((await s.run('status')).content).toBe(copy.linked);
        }));

      it('reports the link again when the activating interaction is retried, and only that one', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { pin, reference } = await approve(s);
          const eventId = '9000000000000000001';
          expect(await s.run('confirm', { reference, pin, eventId })).toEqual({
            content: copy.linked,
          });
          // The worker lost its reply after activating: the same interaction runs again, after
          // the code button and its ticket expired.
          s.knobs.skewMs = 120000;
          expect(await s.run('confirm', { reference, pin, eventId })).toEqual({
            content: copy.linked,
          });
          expect(await s.run('confirm', { reference, pin })).toEqual({ content: copy.expired });
          s.knobs.skewMs = 0;
          expect(await s.run('confirm', { reference, pin })).toEqual({ content: copy.expired });
          expect(await s.row()).toMatchObject({ state: 'active', confirmedBy: eventId });
        }));

      it('red team: the code typed by another member with the victim modal id never links', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { pin, reference, accepted } = await approve(s);
          expect(await s.run('confirm', { reference, pin, actorId: '123456789012345699' })).toEqual(
            { content: copy.expired },
          );
          expect(await s.row()).toMatchObject({ state: 'accepted', revision: accepted.revision });
          expect(await attempts()).toBe(0);
        }));

      it('red team: a wrong code is counted once per interaction, even when replayed', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { pin, reference } = await approve(s);
          const wrong = pin.slice(0, 5) + (pin[5] === 'A' ? 'B' : 'A');
          const eventId = String(++next);
          expect(await s.run('confirm', { reference, pin: wrong, eventId })).toEqual({
            content: copy.pinWrong,
          });
          expect(await s.run('confirm', { reference, pin: wrong, eventId })).toEqual({
            content: copy.pinWrong,
          });
          expect(await attempts()).toBe(1);
          expect((await s.row())?.state).toBe('accepted');
        }));

      it('red team: a wrong final attempt ends the ticket at once, so the right code fails after', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { pin, reference } = await approve(s);
          const wrong = pin.slice(0, 5) + (pin[5] === 'A' ? 'B' : 'A');
          for (let index = 0; index < 4; index++)
            expect(await s.run('confirm', { reference, pin: wrong })).toEqual({
              content: copy.pinWrong,
            });
          // The fifth of five attempts is the last one: it says so instead of inviting a retry.
          expect(await s.run('confirm', { reference, pin: wrong })).toEqual({
            content: copy.pinExhausted,
          });
          expect((await s.row())?.state).toBe('revoked');
          expect(await s.run('confirm', { reference, pin })).toEqual({ content: copy.expired });
          expect((await s.row())?.state).toBe('revoked');
        }));

      it('red team: the code of a previous ticket fails on the next one', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const first = await approve(s);
          await db.models.DiscordConsent.updateOne(
            { channelId },
            { $set: { expiresAt: new Date(Date.now() - 1000) } },
          );
          const second = await approve(s);
          expect(second.token).not.toBe(first.token);
          expect(second.pin).not.toBe(first.pin);
          expect(await s.run('confirm', { reference: second.reference, pin: first.pin })).toEqual({
            content: copy.pinWrong,
          });
          expect((await s.row())?.state).toBe('accepted');
          expect(await s.run('confirm', { reference: second.reference, pin: second.pin })).toEqual({
            content: copy.linked,
          });
        }));

      it('red team: a code submitted after the mode returns to oauth answers expired', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { pin, reference } = await approve(s);
          s.knobs.mode = 'oauth';
          expect(await s.run('confirm', { reference, pin })).toEqual({ content: copy.expired });
          expect((await s.row())?.state).toBe('accepted');
          expect(await attempts()).toBe(0);
        }));

      it('red team: the browser user who lost access to the agent is not linked', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const { pin, reference } = await approve(s);
          s.knobs.allowed = false;
          expect(await s.run('confirm', { reference, pin })).toEqual({ content: copy.expired });
          expect((await s.row())?.state).toBe('accepted');
        }));

      it('red team: a code before any browser accepted, or with a button id, answers expired', () =>
        tenantStorage.run({ tenantId }, async () => {
          const s = await modal();
          const reply = await s.run('link');
          const pin = components.pin('f'.repeat(64), randomUUID(), userId);
          expect(await s.run('confirm', { reference: reference(reply), pin })).toEqual({
            content: copy.expired,
          });
          const accepted = await approve(s);
          const button = buttons(accepted.reply).slice(-1)[0]?.custom_id;
          expect(await s.run('confirm', { reference: button, pin: accepted.pin })).toEqual({
            content: copy.expired,
          });
          expect((await s.row())?.state).toBe('accepted');
        }));
    });
  });

  it('authenticates the dedicated provider before signed ping or command admission', async () => {
    expect(acceptsChannelServiceToken('Bearer ' + discord, slack)).toBe(false);
    info.mockClear();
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
    expect(
      info.mock.calls.map(([event, fields]) => [event, fields?.reason, fields?.httpStatus]),
    ).toEqual(
      [
        ['unauthorized_gateway', 401],
        ['ok', 200],
        ['unknown_application', 401],
        ['application_mismatch', 400],
        ['bad_signature', 401],
        ['timestamp_skew', 401],
        ['disabled', 404],
      ].map((row) => ['discord.ingress.decision', ...row]),
    );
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
      const budgetMs = discordChannelConfigSchema.parse({}).ingress.interactionTimeoutMs;
      simulateRtt(200);
      try {
        await send().expect(200);
        expect(virtualElapsedMs).toBeGreaterThan(0);
        expect(virtualElapsedMs).toBeLessThan(budgetMs);
      } finally {
        stopSimulation();
        await db.models.DiscordInbox.collection.deleteMany({});
      }
    },
  );

  it('acknowledges a linked public ask within the deadline with 250 ms database reads', async () => {
    const channelId = '697';
    const agent = new mongoose.Types.ObjectId();
    const agentId = 'agent_' + agent;
    const methods = createMethods(db);
    const bindings = createDiscordBindingStorage(db);
    const consent = createDiscordConsentStorage(db);
    await tenantStorage.run({ tenantId }, async () => {
      const guild = await createDiscordGuildStorage(db).read(applicationId, '456');
      if (!guild) throw new Error('Missing fixture installation');
      const operationId = randomUUID();
      const grant = await bindings.assign({
        applicationId,
        guildId: '456',
        installationId: guild.installationId,
        externalChannelId: channelId,
        agentId,
        actorId: String(actor),
        operationId,
        installationRevision: guild.revision,
        applicationRevision: revision,
      });
      if (!grant.ok) throw new Error(grant.code);
      await db.models.Agent.collection.insertOne({ _id: agent, id: agentId, tenantId });
      await db.models.AclEntry.collection.insertOne({
        tenantId,
        principalType: PrincipalType.USER,
        principalId: actor,
        resourceType: ResourceType.AGENT,
        resourceId: agent,
        permBits: PermissionBits.VIEW,
      });
      await db.models.DiscordConsent.collection.insertOne({
        tenantId,
        applicationId,
        installationId: guild.installationId,
        applicationOwner: String(actor),
        installationOwner: String(actor),
        guildId: '456',
        channelId,
        actorId: '765',
        bindingRevision: operationId,
        registrationGeneration,
        userId: String(actor),
        revision: randomUUID(),
        state: 'active',
        ticketHash: randomUUID(),
        linkId: randomUUID(),
        expiresAt: new Date(Date.now() + 60000),
      });
    });
    const resolveAskSender = createDiscordAskSender({
      security: createDiscordApplicationLookup(db),
      admission: createDiscordAdmissionLookup(db),
      bindings,
      consent,
      canUse: createDiscordAgentAccess({
        access: methods,
        findUser: (filter) => createModels(db).User.findOne(filter).lean(),
      }),
    });
    let preAskWaves = 0;
    let pendingAsk: Promise<unknown> | undefined;
    sender.mockImplementation(
      (
        interaction: Parameters<typeof resolveAskSender>[0],
        admitted?: Parameters<typeof resolveAskSender>[1],
      ) => {
        if (simulatedRttMs > 0) preAskWaves = waveCount;
        const run = askPhase.run('sender', () => resolveAskSender(interaction, admitted));
        pendingAsk = run;
        return run;
      },
    );
    const send = () =>
      submit(
        envelope({
          ...event(2),
          channel_id: channelId,
          data: {
            name: 'ask',
            type: 1,
            id: '433',
            options: [
              { type: 3, name: 'prompt', value: 'Example' },
              { type: 5, name: 'public', value: true },
            ],
          },
        }),
      );
    try {
      await send().expect(200, { type: 5, data: { flags: 0 } });
      const rttMs = 250;
      const budgetMs = discordChannelConfigSchema.parse({}).ingress.interactionTimeoutMs;
      const publicCheckBudgetMs = Math.floor(budgetMs * 0.6);
      preAskWaves = 0;
      simulateRtt(rttMs);
      await send().expect(200, { type: 5, data: { flags: 64 } });
      const totalWaves = waveCount;
      const postAskWaves = totalWaves - preAskWaves;
      const simulatedAckMs =
        Math.max(preAskWaves * rttMs, publicCheckBudgetMs) + postAskWaves * rttMs;
      expect(preAskWaves).toBeGreaterThan(0);
      expect(totalWaves).toBeLessThanOrEqual(8);
      expect(simulatedAckMs).toBeLessThan(budgetMs);
    } finally {
      stopSimulation();
      await pendingAsk?.catch(() => undefined);
      sender.mockReset();
      await db.models.DiscordInbox.collection.deleteMany({});
    }
  });

  it('signs the chosen ask visibility and replays the original ACK after authority changes', async () => {
    await tenantStorage.run({ tenantId }, async () => {
      const guild = await createDiscordGuildStorage(db).read(applicationId, '456');
      if (!guild) throw new Error('Missing fixture installation');
      const grant = await createDiscordBindingStorage(db).assign({
        applicationId,
        guildId: '456',
        installationId: guild.installationId,
        externalChannelId: '685',
        agentId: 'ask-agent',
        actorId: String(actor),
        operationId: randomUUID(),
        installationRevision: guild.revision,
        applicationRevision: revision,
      });
      if (!grant.ok) throw new Error(grant.code);
    });
    const start = Date.now() - 4000;
    const ask = (offset: number, visible: boolean) =>
      envelope({
        ...event(2, start + offset),
        channel_id: '685',
        data: {
          name: 'ask',
          type: 1,
          id: '433',
          options: [
            { type: 3, name: 'prompt', value: 'Example' },
            { type: 5, name: 'public', value: visible },
          ],
        },
      });
    const original = ask(0, true);
    await submit({ ...original, signature: '00'.repeat(64) }).expect(401);
    sender.mockResolvedValue({ userId: String(actor), revision: randomUUID() });
    await submit(original).expect(200, { type: 5, data: { flags: 0 } });
    sender.mockClear();
    await submit(ask(1, false)).expect(200, { type: 5, data: { flags: 64 } });
    expect(sender).not.toHaveBeenCalled();
    sender.mockResolvedValue(null);
    await submit(original).expect(200, { type: 5, data: { flags: 0 } });
    await submit(ask(2, true)).expect(200, { type: 5, data: { flags: 64 } });
    sender.mockRejectedValueOnce(new Error('eligibility unavailable'));
    await submit(ask(3, true)).expect(200, { type: 5, data: { flags: 64 } });
    expect(await db.models.DiscordInbox.collection.countDocuments({})).toBe(4);
    await db.models.DiscordInbox.collection.deleteMany({});
  });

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
    const keys = createDiscordDeploymentKeys(process.env);
    expect(rows[0].encryptedPayload).toMatch(/^v4:/);
    await expect(
      keys.open(
        'inbox',
        rows[0].encryptedPayload,
        discordInboxScope(rows[0].tenantId ?? undefined, '123', '1'),
      ),
    ).rejects.toMatchObject({ code: 'tampered' });
    const opened = await keys.open(
      'inbox',
      rows[0].encryptedPayload,
      discordInboxScope(rows[0].tenantId ?? undefined, rows[0].applicationId, rows[0].eventId),
    );
    expect(JSON.parse(opened)).toMatchObject({
      command: 'link',
      commandId: '431',
      registrationGeneration,
      token: command.token,
      bindingRevision: null,
      applicationRevision: revision,
    });
  });

  it('opens the code modal only while the deployment links in modal_pin mode', async () => {
    const id = createDiscordComponents(createDiscordDeploymentKeys(process.env)).sign(
      'pin',
      { applicationId, guildId: '456', channelId: '678', actorId: '765' },
      Date.now() + 60000,
    );
    const click = () => ({
      ...event(3, Date.now() + 2000),
      data: { component_type: 2, id: 2, custom_id: id },
    });
    expect((await submit(envelope(click())).expect(200)).body).toMatchObject({ type: 4 });
    mode = 'modal_pin';
    try {
      expect((await submit(envelope(click())).expect(200)).body).toMatchObject({ type: 9 });
    } finally {
      mode = 'oauth';
    }
  });

  it('answers a button click whose data.id is the integer component id Discord sends', async () => {
    const click = {
      ...event(3, Date.now() + 2000),
      data: { component_type: 2, id: 2, custom_id: 'c'.repeat(43) },
    };
    const reply = await submit(envelope(click)).expect(200);
    expect(reply.body).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(await db.models.DiscordInbox.collection.findOne({ eventId: click.id })).toBeNull();
  });
});
