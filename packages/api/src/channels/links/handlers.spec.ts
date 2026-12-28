import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import {
  createModels,
  runAsSystem,
  tenantStorage,
  createDiscordConsentStorage,
  createSlackWorkspaceStorage,
  createChannelIdentityStorage,
} from '@librechat/data-schemas';
import type { ChannelIdentityRecord } from '@librechat/data-schemas';
import { createDiscordPersonalLinks } from '../discord/personal';
import { createChannelIdentityHandlers } from '../identityHttp';
import { createSameOriginGuard } from '~/middleware/origin';
import { createChannelIdentityService } from '../identity';
import { createChannelLinkHandlers } from './handlers';
import { createSlackLinkAdapter } from './slack';

const tenantId = 'tenant-a';
const installationId = randomUUID();
const hour = 3_600_000;
let mongo: MongoMemoryReplSet;
let app: express.Express;
let consent: ReturnType<typeof createDiscordConsentStorage>;
let slackStorage: ReturnType<typeof createChannelIdentityStorage>;
let inspect: jest.Mock;
const onUnlink = jest.fn(async (_userId: string) => undefined);
let discordAccess: (userId: string, agentId: string) => Promise<boolean> = async () => true;

const consentRow = (
  channelId: string,
  state: 'accepted' | 'active' | 'revoked',
  expiresAt = new Date(Date.now() + hour),
  userId = 'user-a',
) => ({
  tenantId,
  applicationId: '10',
  guildId: '20',
  installationId,
  installationOwner: 'owner',
  applicationOwner: 'owner',
  channelId,
  actorId: '40',
  bindingRevision: randomUUID(),
  registrationGeneration: randomUUID(),
  linkId: randomUUID(),
  revision: randomUUID(),
  state,
  userId,
  ticketHash: randomUUID(),
  issuedBy: '51',
  expiresAt,
});
const slackRow = (
  n: number,
  state: ChannelIdentityRecord['state'],
  userId = 'user-a',
): ChannelIdentityRecord => ({
  tenantId,
  userId,
  linkId: `slack-link-${userId}-${n}`.padEnd(43, 'x'),
  revision: `slack-rev-${n}`,
  state,
  ticketHash: `hash-${userId}-${n}`,
  ticketExpiresAtMs: Date.now() + hour,
  expiresAtMs: Date.now() + hour,
  identity: {
    tenantId,
    channelId: 'channel-a',
    channelRevision: 'rev-1',
    teamId: 'T1',
    externalUserId: `U${n}`,
    agentId: 'agent-a',
  },
});
const discordRows = [
  consentRow('301', 'active'),
  consentRow('302', 'accepted'),
  consentRow('303', 'revoked'),
  consentRow('304', 'active', new Date(Date.now() - 1000)),
  consentRow('305', 'active'),
  consentRow('306', 'active'),
];
const slackRows = [
  slackRow(1, 'active'),
  slackRow(2, 'accepted'),
  slackRow(3, 'revoked'),
  slackRow(4, 'active'),
  slackRow(5, 'active'),
];

let slackAccess: (agentId: string) => Promise<boolean> = async () => true;
let credentialsGone = false;

function build(withDiscord = true, summaryScanLimit = 200, enabled = true, snapshotLimit = 10_000) {
  slackStorage = createChannelIdentityStorage(mongoose);
  const identity = createChannelIdentityService({
    storage: slackStorage,
    verifyLinkAccount: async () => true,
    channelIsCurrent: async () => true,
    canUse: (identity) => slackAccess(identity.agentId),
    ticketLifetimeMs: hour,
    linkLifetimeMs: hour,
  });
  const application = {
    applicationId: '10',
    generation: 'g',
    credentialEpoch: 1,
    createdBy: 'owner',
    revision: 'app-rev',
    botUserId: '50',
    publicKey: 'a'.repeat(64),
    name: 'Bot',
  };
  const personal = createDiscordPersonalLinks({
    consent,
    bindings: {
      read: async (input, token) =>
        input.externalChannelId === '306'
          ? null
          : { agentId: 'agent', createdBy: 'owner', installationRevision: 'r', token: token ?? '' },
    },
    guilds: {
      read: async () => ({
        installationId,
        applicationId: '10',
        guildId: '20',
        name: 'Guild',
        revision: 'r',
        state: 'active',
      }),
    },
    applications: {
      read: async () => application,
      credentials: async () =>
        credentialsGone
          ? null
          : {
              ...application,
              encryptedBotToken: 'sealed',
              encryptedClientSecret: 'sealed',
            },
    },
    readSettings: async () => discordChannelConfigSchema.parse({ enabled }),
    canUse: (userId, agentId) => discordAccess(userId, agentId),
    keys: { open: async () => 'bot-token' },
    provider: () => ({ inspectChannel: inspect }),
  });
  const legacy = createChannelIdentityHandlers({
    identity,
    personal,
    onUnlink,
    guard: () => async () => undefined,
  });
  const links = createChannelLinkHandlers({
    registrations: [
      { name: 'slack', channels: { links: createSlackLinkAdapter(identity) } },
      { name: 'discord', channels: withDiscord ? { links: personal.links } : {} },
    ],
    onUnlink,
    links: async () => ({ pageSize: 20, summaryScanLimit, snapshotLimit }),
  });
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    if (req.get('x-test-user'))
      Object.assign(req, {
        user: { id: req.get('x-test-user'), tenantId: req.get('x-test-user-tenant') ?? tenantId },
      });
    tenantStorage.run({ tenantId }, () => next());
  });
  const sameOrigin = createSameOriginGuard({ trustedOrigins: [] });
  server.get('/links', legacy.list);
  server.get('/links/summary', links.summary);
  server.get('/links/:provider', links.page);
  server.delete('/links/:provider/:linkId', sameOrigin, links.revoke);
  server.delete('/links/:provider', links.known, sameOrigin, links.revokeAll);
  server.delete('/links/:linkId', sameOrigin, legacy.revoke);
  return server;
}

const get = (path: string, user = 'user-a') => request(app).get(path).set('x-test-user', user);
const del = (path: string, user = 'user-a') =>
  request(app).delete(path).set('x-test-user', user).set('Sec-Fetch-Site', 'same-origin');
async function pages(provider: string) {
  const all: Array<{ linkId: string; [key: string]: unknown }> = [];
  let cursor: string | null = null;
  let count = 0;
  do {
    const res: request.Response = await get(
      `/links/${provider}?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
    ).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    all.push(...res.body.items);
    cursor = res.body.nextCursor;
    count++;
  } while (cursor);
  return { all, count };
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  consent = createDiscordConsentStorage(mongoose);
  createSlackWorkspaceStorage(mongoose);
  await mongoose.models.ChannelIdentity.init();
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.ChannelIdentity.deleteMany({});
    await mongoose.models.DiscordConsent.deleteMany({});
    await mongoose.models.AgentChannel.deleteMany({});
    await mongoose.models.SlackWorkspace.deleteMany({});
    await mongoose.models.DiscordConsent.collection.insertMany(
      discordRows.map((row) => ({ ...row })),
    );
    await mongoose.models.ChannelIdentity.collection.insertMany(
      [...slackRows, slackRow(9, 'active', 'user-b')].map((row) => ({ ...row })),
    );
  });
  inspect = jest.fn(async ({ channelId }: { channelId: string }) => ({
    ok: true,
    value: { channelId, name: 'chan-' + channelId, missingNativePermissions: [] },
  }));
  app = build();
});

test('summary counts each provider from the database and hides providers without rows', async () => {
  const res = await get('/links/summary').expect(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.body.providers).toEqual([
    {
      provider: 'slack',
      activeCount: 3,
      attentionCount: 1,
      totalCount: 5,
      status: 'attention',
    },
    // The waiting row, plus 306 whose binding read rejects it (as it does after an interrupted
    // installer deletion): the summary applies the page's own rule, not a parallel predicate.
    {
      provider: 'discord',
      activeCount: 3,
      attentionCount: 2,
      totalCount: 6,
      status: 'attention',
    },
  ]);
  expect(inspect).not.toHaveBeenCalled();
  const { items } = (await get('/links/discord?limit=50').expect(200)).body;
  expect(
    items.filter(({ state }: { state: string }) => state === 'unavailable' || state === 'pending'),
  ).toHaveLength(2);
  expect((await get('/links/summary', 'user-c').expect(200)).body).toEqual({ providers: [] });
});

test('a Slack link whose agent access was revoked counts as needing attention', async () => {
  slackAccess = async () => false;
  try {
    const { body } = await get('/links/summary').expect(200);
    expect(body.providers[0]).toMatchObject({
      provider: 'slack',
      activeCount: 3,
      attentionCount: 4,
      status: 'attention',
    });
  } finally {
    slackAccess = async () => true;
  }
});

test('a disabled Discord deployment counts its live links as needing attention', async () => {
  app = build(true, 200, false);
  const { providers } = (await get('/links/summary').expect(200)).body;
  expect(providers.find(({ provider }: { provider: string }) => provider === 'discord')).toEqual({
    provider: 'discord',
    activeCount: 3,
    attentionCount: 4,
    totalCount: 6,
    status: 'attention',
  });
});

test('Discord links whose application credentials are gone need attention on both views', async () => {
  credentialsGone = true;
  try {
    const { providers } = (await get('/links/summary').expect(200)).body;
    expect(
      providers.find(({ provider }: { provider: string }) => provider === 'discord'),
    ).toMatchObject({
      activeCount: 3,
      attentionCount: 4,
    });
    const { items } = (await get('/links/discord?limit=50').expect(200)).body;
    expect(items.filter(({ state }: { state: string }) => state === 'active')).toHaveLength(0);
  } finally {
    credentialsGone = false;
  }
});

test('Discord pages resolve destination names only for the rows of each page', async () => {
  const first = await get('/links/discord?limit=2').expect(200);
  expect(first.body.items).toHaveLength(2);
  expect(inspect).toHaveBeenCalledTimes(2);
  const { all, count } = await pages('discord');
  expect(count).toBe(3);
  expect(inspect).toHaveBeenCalledTimes(5);
  expect(all).toEqual([
    expect.objectContaining({
      linkId: discordRows[0].linkId,
      scopeType: 'channel',
      state: 'active',
      workspaceName: 'Guild',
      channelName: 'chan-301',
      expiresAtMs: discordRows[0].expiresAt.getTime(),
    }),
    expect.objectContaining({ state: 'pending', reason: 'awaiting_confirmation' }),
    { ...pick(discordRows[2]), state: 'revoked' },
    { ...pick(discordRows[3]), state: 'expired' },
    expect.objectContaining({ state: 'active', channelName: 'chan-305' }),
    { ...pick(discordRows[5]), state: 'unavailable', reason: 'binding_changed' },
  ]);
  expect(all[0].linkId).not.toMatch(/^discord\./);
});

test('Discord accepted rows are pending only when their destination still resolves', async () => {
  const accepted = discordRows[1];
  const moved = { ...consentRow('306', 'accepted'), actorId: '41' };
  await runAsSystem(() => mongoose.models.DiscordConsent.collection.insertOne({ ...moved }));
  const { all } = await pages('discord');
  expect(all.find((row) => row.linkId === accepted.linkId)).toMatchObject({
    state: 'pending',
    reason: 'awaiting_confirmation',
  });
  expect(all.find((row) => row.linkId === moved.linkId)).toMatchObject({
    state: 'unavailable',
    reason: 'binding_changed',
  });
  app = build(true, 200, false);
  const disabled = await get('/links/discord?limit=50').expect(200);
  expect(disabled.body.items[1]).toMatchObject({
    linkId: accepted.linkId,
    state: 'unavailable',
    reason: 'provider_disabled',
  });
});

function pick(row: (typeof discordRows)[number]) {
  return {
    linkId: row.linkId,
    revision: row.revision,
    scopeType: 'channel',
    expiresAtMs: row.expiresAt.getTime(),
  };
}

test('Slack pages map identity views with the agent, actor and active team name', async () => {
  await runAsSystem(async () => {
    await mongoose.models.SlackWorkspace.collection.insertOne({
      tenantId,
      workspaceId: 'W1',
      appId: 'A1',
      teamId: 'T1',
      teamName: 'Acme',
      status: 'active',
    });
    await mongoose.models.AgentChannel.collection.insertOne({
      tenantId,
      channelId: 'channel-a',
      agentId: 'agent-a',
      createdBy: 'owner',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'rev-1',
      workspaceId: 'W1',
    });
  });
  const { all, count } = await pages('slack');
  expect(count).toBe(3);
  expect(all.map((item) => item.linkId)).toEqual(slackRows.map((row) => row.linkId));
  expect(all[0]).toEqual({
    linkId: slackRows[0].linkId,
    revision: slackRows[0].revision,
    scopeType: 'agent',
    agentId: 'agent-a',
    workspaceName: 'Acme',
    state: 'active',
    expiresAtMs: slackRows[0].expiresAtMs,
  });
  expect(all[1]).toMatchObject({ state: 'pending', reason: 'awaiting_confirmation' });
  expect(all[2]).toMatchObject({ state: 'revoked' });

  await mongoose.models.ChannelIdentity.create({
    tenantId,
    userId: 'user-a',
    linkId: 'slack-ws-link'.padEnd(43, 'w'),
    revision: 'slack-ws-rev',
    scope: 'workspace',
    originChannelId: 'channel-a',
    state: 'active',
    ticketHash: 'hash-ws',
    ticketExpiresAtMs: Date.now() + hour,
    expiresAtMs: Date.now() + hour,
    lastUsedAtMs: Date.now() - 1000,
    actorHandle: 'alice',
    identity: {
      tenantId,
      channelId: 'workspace:A1:T1',
      channelRevision: 'rev-1',
      teamId: 'T1',
      appId: 'A1',
      externalUserId: 'U99',
      agentId: 'agent-a',
    },
  });
  const updated = await pages('slack');
  const workspaceItem = updated.all.find((entry) => entry.scopeType === 'workspace');
  expect(workspaceItem).toMatchObject({
    scopeType: 'workspace',
    workspaceName: 'Acme',
    actorHandle: 'alice',
    state: 'active',
  });
  expect(workspaceItem).not.toHaveProperty('agentId');
  expect(workspaceItem?.lastUsedAtMs).toBeDefined();
});

test('rejects unknown providers and malformed page input', async () => {
  expect((await get('/links/telegram').expect(404)).body).toEqual({
    error: { code: 'unknown_provider' },
  });
  for (const query of ['limit=0', 'limit=51', 'limit=x', 'cursor=zz', 'cursor=a&cursor=b'])
    expect((await get('/links/discord?' + query).expect(400)).body).toEqual({
      error: { code: 'invalid_input' },
    });
  await get('/links/slack?cursor=' + 'g'.repeat(24)).expect(400);
  app = build(false);
  expect((await get('/links/discord').expect(503)).body).toEqual({
    error: { code: 'unavailable' },
  });
  // A registered provider without links never falls through to the legacy single revoke.
  expect((await del('/links/discord').send({ expectedActiveCount: 1 }).expect(503)).body).toEqual({
    error: { code: 'unavailable' },
  });
  expect((await get('/links/summary').expect(200)).body.providers).toHaveLength(1);
});

test('only an unlink that worked removes what is stored for the runs of that user', async () => {
  const [row, other] = slackRows;
  const refused = [
    () => del(`/links/slack/${row.linkId}`).send({ revision: 'stale' }),
    () => del('/links/slack').send({ expectedActiveCount: 99 }),
    () => del(`/links/${row.linkId}`).send({ revision: 'stale' }),
    () => del(`/links/discord.${randomUUID()}`).send({ revision: randomUUID() }),
  ];
  onUnlink.mockClear();
  for (const unlink of refused) await unlink();
  expect(onUnlink).not.toHaveBeenCalled();

  await del(`/links/slack/${row.linkId}`).send({ revision: row.revision }).expect(200);
  expect(onUnlink.mock.calls).toEqual([['user-a']]);

  /** The link is gone, but the user must hear that the sign-in is still there. */
  onUnlink.mockRejectedValueOnce(new Error('store unavailable'));
  await del(`/links/slack/${other.linkId}`).send({ revision: other.revision }).expect(503);
});

test('single revoke is a revision CAS that returns the new revision', async () => {
  const [row] = discordRows;
  await del(`/links/discord/${row.linkId}`).send({ revision: randomUUID() }).expect(409);
  await del(`/links/discord/not-a-uuid`).send({ revision: row.revision }).expect(400);
  await del(`/links/discord/${row.linkId}`).send({}).expect(400);
  const done = await del(`/links/discord/${row.linkId}`)
    .send({ revision: row.revision })
    .expect(200);
  expect(done.body).toEqual({
    provider: 'discord',
    linkId: row.linkId,
    state: 'revoked',
    revision: expect.any(String),
  });
  expect(done.body.revision).not.toBe(row.revision);
  await del(`/links/discord/${row.linkId}`).send({ revision: row.revision }).expect(409);
  await del(`/links/discord/${row.linkId}`, 'user-b')
    .send({ revision: done.body.revision })
    .expect(409);
  const slack = slackRows[0];
  await del(`/links/slack/${slack.linkId}`).send({ revision: 'stale' }).expect(409);
  const revoked = await del(`/links/slack/${slack.linkId}`)
    .send({ revision: slack.revision })
    .expect(200);
  expect(revoked.body).toMatchObject({ provider: 'slack', state: 'revoked' });
  expect(revoked.body.revision).not.toBe(slack.revision);
});

test('bulk revoke confirms the active count and leaves rows created after the snapshot', async () => {
  expect((await del('/links/discord').send({ expectedActiveCount: 1 }).expect(409)).body).toEqual({
    error: { code: 'changed', activeCount: 3 },
  });
  await del('/links/discord').send({ expectedActiveCount: -1 }).expect(400);
  const late = consentRow('307', 'active');
  const snapshot = consent.revocable.bind(consent);
  const spy = jest.spyOn(consent, 'revocable').mockImplementationOnce(async (...args) => {
    const ids = await snapshot(...args);
    await mongoose.models.DiscordConsent.collection.insertOne({ ...late });
    return ids;
  });
  try {
    // The three confirmed active links go, and so does the approval awaiting confirmation (302).
    expect((await del('/links/discord').send({ expectedActiveCount: 3 }).expect(200)).body).toEqual(
      { provider: 'discord', revokedCount: 4 },
    );
  } finally {
    spy.mockRestore();
  }
  const survivor = await mongoose.models.DiscordConsent.collection.findOne({ linkId: late.linkId });
  expect(survivor?.state).toBe('active');
  expect((await del('/links/slack').send({ expectedActiveCount: 0 }).expect(409)).body).toEqual({
    error: { code: 'changed', activeCount: 3 },
  });
  expect((await del('/links/slack').send({ expectedActiveCount: 3 }).expect(200)).body).toEqual({
    provider: 'slack',
    revokedCount: 3,
  });
  const other = await mongoose.models.ChannelIdentity.collection.findOne({ userId: 'user-b' });
  expect(other?.state).toBe('active');
});

test('summary and bulk revoke cover every active link past a scan page of history', async () => {
  await runAsSystem(async () => {
    await mongoose.models.ChannelIdentity.deleteMany({});
    await mongoose.models.DiscordConsent.deleteMany({});
    await mongoose.models.AgentChannel.deleteMany({});
    await mongoose.models.SlackWorkspace.deleteMany({});
    await mongoose.models.DiscordConsent.collection.insertMany([
      consentRow('401', 'revoked'),
      consentRow('402', 'revoked'),
      consentRow('403', 'active', new Date(Date.now() - 1000)),
      ...['404', '405', '406', '407', '408'].map((channel) => consentRow(channel, 'active')),
    ]);
    await mongoose.models.ChannelIdentity.collection.insertMany([
      slackRow(1, 'revoked'),
      { ...slackRow(2, 'active'), expiresAtMs: Date.now() - 1000 },
      slackRow(3, 'revoked'),
      ...[4, 5, 6, 7, 8].map((n) => slackRow(n, 'active')),
    ]);
  });
  app = build(true, 2);
  const summary = await get('/links/summary').expect(200);
  expect(summary.body.providers).toEqual([
    expect.objectContaining({ provider: 'slack', activeCount: 5, totalCount: 8 }),
    expect.objectContaining({ provider: 'discord', activeCount: 5, totalCount: 8 }),
  ]);
  for (const provider of ['slack', 'discord']) {
    expect(
      (
        await del('/links/' + provider)
          .send({ expectedActiveCount: 2 })
          .expect(409)
      ).body,
    ).toEqual({ error: { code: 'changed', activeCount: 5 } });
    expect(
      (
        await del('/links/' + provider)
          .send({ expectedActiveCount: 5 })
          .expect(200)
      ).body,
    ).toEqual({ provider, revokedCount: 5 });
  }
  const [discord, slack] = await Promise.all([
    mongoose.models.DiscordConsent.collection.countDocuments({ state: 'active' }),
    mongoose.models.ChannelIdentity.collection.countDocuments({
      state: 'active',
      expiresAtMs: { $gt: Date.now() },
    }),
  ]);
  expect({ discord, slack }).toEqual({ discord: 1, slack: 0 });
});

test('bulk revoke touches only the confirmed snapshot across full batches', async () => {
  const discord = ['501', '502', '503', '504'].map((channel) => consentRow(channel, 'active'));
  const slack = [11, 12, 13, 14].map((n) => slackRow(n, 'active'));
  await runAsSystem(async () => {
    await mongoose.models.ChannelIdentity.deleteMany({});
    await mongoose.models.DiscordConsent.deleteMany({});
    await mongoose.models.AgentChannel.deleteMany({});
    await mongoose.models.SlackWorkspace.deleteMany({});
    await mongoose.models.DiscordConsent.collection.insertMany(discord.map((row) => ({ ...row })));
    await mongoose.models.ChannelIdentity.collection.insertMany(slack.map((row) => ({ ...row })));
  });
  app = build(true, 2);
  const lateDiscord = consentRow('505', 'active');
  const renewed = randomUUID();
  const revokeMany = consent.revokeMany.bind(consent);
  const discordSpy = jest.spyOn(consent, 'revokeMany').mockImplementationOnce(async (...args) => {
    const count = await revokeMany(...args);
    // Between two full batches: a new consent and an in-place renewal of a snapshot row.
    await mongoose.models.DiscordConsent.collection.insertOne({ ...lateDiscord });
    await mongoose.models.DiscordConsent.collection.updateOne(
      { linkId: discord[3].linkId },
      { $set: { revision: renewed } },
    );
    return count;
  });
  const lateSlack = slackRow(15, 'active');
  const revokeLinks = slackStorage.revokeChannelLinks.bind(slackStorage);
  const slackSpy = jest
    .spyOn(slackStorage, 'revokeChannelLinks')
    .mockImplementationOnce(async (...args) => {
      // A row created and a row renewed after the snapshot was read stay active.
      await mongoose.models.ChannelIdentity.collection.insertOne({ ...lateSlack });
      await mongoose.models.ChannelIdentity.collection.updateOne(
        { linkId: slack[3].linkId },
        { $set: { revision: 'renewed' } },
      );
      return revokeLinks(...args);
    });
  try {
    expect((await del('/links/discord').send({ expectedActiveCount: 4 }).expect(200)).body).toEqual(
      { provider: 'discord', revokedCount: 3 },
    );
    expect((await del('/links/slack').send({ expectedActiveCount: 4 }).expect(200)).body).toEqual({
      provider: 'slack',
      revokedCount: 3,
    });
  } finally {
    discordSpy.mockRestore();
    slackSpy.mockRestore();
  }
  const state = async (model: string, linkId: string) =>
    (await mongoose.models[model].collection.findOne({ linkId }))?.state;
  expect(await state('DiscordConsent', lateDiscord.linkId)).toBe('active');
  expect(await state('DiscordConsent', discord[3].linkId)).toBe('active');
  expect(await state('DiscordConsent', discord[2].linkId)).toBe('revoked');
  expect(await state('ChannelIdentity', lateSlack.linkId)).toBe('active');
  expect(await state('ChannelIdentity', slack[3].linkId)).toBe('active');
  expect(await state('ChannelIdentity', slack[2].linkId)).toBe('revoked');
});

test('bulk revoke refuses a snapshot above the cap instead of revoking part of it', async () => {
  const pageLinks = slackStorage.pageChannelLinks.bind(slackStorage);
  const big = jest.spyOn(slackStorage, 'pageChannelLinks').mockImplementation(async (...args) => {
    const page = await pageLinks(...args);
    return { records: Array(10_001).fill(page.records[0]), next: null };
  });
  const many = jest
    .spyOn(consent, 'revocable')
    .mockResolvedValue(Array(10_001).fill({ id: 'a'.repeat(24), revision: randomUUID() }));
  const revoked = jest.spyOn(consent, 'revokeMany');
  try {
    for (const provider of ['slack', 'discord'])
      expect(
        (
          await del('/links/' + provider)
            .send({ expectedActiveCount: 10_001 })
            .expect(503)
        ).body,
      ).toEqual({ error: { code: 'unavailable' } });
    expect(revoked).not.toHaveBeenCalled();
  } finally {
    big.mockRestore();
    many.mockRestore();
    revoked.mockRestore();
  }
  expect(
    await mongoose.models.ChannelIdentity.collection.countDocuments({ state: 'revoked' }),
  ).toBe(1);
});

test('a row whose access is revoked while Discord answers is not shown as active', async () => {
  let calls = 0;
  discordAccess = async () => ++calls === 1;
  try {
    const { body } = await get('/links/discord?limit=1').expect(200);
    expect(body.items[0]).toMatchObject({ state: 'unavailable', reason: 'access_revoked' });
    expect(body.items[0]).not.toHaveProperty('channelName');
  } finally {
    discordAccess = async () => true;
  }
});

test('bulk revoke follows the configured snapshot limit', async () => {
  app = build(true, 200, true, 1);
  for (const provider of ['slack', 'discord']) {
    const { body } = await get('/links/summary').expect(200);
    const count = body.providers.find(
      (row: { provider: string }) => row.provider === provider,
    ).activeCount;
    expect(count).toBeGreaterThan(1);
    expect(
      (
        await del('/links/' + provider)
          .send({ expectedActiveCount: count })
          .expect(503)
      ).body,
    ).toEqual({ error: { code: 'unavailable' } });
  }
  app = build();
});

test('a page asks storage for at most the configured page size', async () => {
  const page = jest.spyOn(consent, 'page');
  try {
    await get('/links/discord?limit=50').expect(200);
    expect(page.mock.calls.every(([, input]) => input.limit === 20)).toBe(true);
  } finally {
    page.mockRestore();
  }
});

test('a provider outage answers 503 instead of a summary without that provider', async () => {
  const tally = jest.spyOn(consent, 'tally').mockRejectedValueOnce(new Error('secret detail'));
  try {
    const res = await get('/links/summary').expect(503);
    expect(res.body).toEqual({ error: { code: 'unavailable' } });
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
  } finally {
    tally.mockRestore();
  }
});

test('legacy list and single revoke keep working beside the provider routes', async () => {
  const list = await get('/links').expect(200);
  expect(list.body).toHaveLength(slackRows.length + discordRows.length);
  expect(list.body).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ provider: 'discord', linkId: 'discord.' + discordRows[0].linkId }),
      expect.objectContaining({ linkId: slackRows[0].linkId, state: 'active' }),
    ]),
  );
  const slack = slackRows[3];
  expect(
    (await del(`/links/${slack.linkId}`).send({ revision: slack.revision }).expect(200)).body,
  ).toMatchObject({ ok: true, value: { linkId: slack.linkId, state: 'revoked' } });
  const discord = discordRows[4];
  expect(
    (await del(`/links/discord.${discord.linkId}`).send({ revision: discord.revision }).expect(200))
      .body,
  ).toEqual({
    ok: true,
    value: { provider: 'discord', linkId: 'discord.' + discord.linkId, state: 'revoked' },
  });
  expect((await del('/links/unknown').send({}).expect(400)).body).toEqual({
    ok: false,
    error: { code: 'changed' },
  });
});

test('rejects a cross-tenant account and hides storage failure detail', async () => {
  const denied = await get('/links/summary').set('x-test-user-tenant', 'tenant-b').expect(403);
  expect(denied.body).toEqual({ error: { code: 'forbidden' } });
  await request(app).get('/links/slack').expect(401);
  const outage = jest.spyOn(consent, 'page').mockRejectedValue(new Error('secret detail'));
  try {
    const res = await get('/links/discord').expect(503);
    expect(res.body).toEqual({ error: { code: 'unavailable' } });
    expect(JSON.stringify(res.body)).not.toMatch(/secret/);
  } finally {
    outage.mockRestore();
  }
});
