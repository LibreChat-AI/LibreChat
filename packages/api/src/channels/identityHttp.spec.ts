import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  createChannelIdentityStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import type { SlackProfileReader } from './slackProfile';
import { createChannelIdentityHandlers } from './identityHttp';
import { createSameOriginGuard } from '~/middleware/origin';
import { createChannelIdentityService } from './identity';
import { createChannelHandlers } from './service';

const serviceToken = 'local-channel-identity-test-token-32-characters';
const tenantId = 'tenant-a';
type Discord = NonNullable<Parameters<typeof createChannelIdentityHandlers>[0]['discord']>;
const discord = {
  preview: jest.fn<ReturnType<Discord['preview']>, Parameters<Discord['preview']>>(),
  accept: jest.fn<ReturnType<Discord['accept']>, Parameters<Discord['accept']>>(),
};
const readSlackProfile = jest.fn<ReturnType<SlackProfileReader>, Parameters<SlackProfileReader>>();
let mongo: MongoMemoryReplSet;
let app: express.Express;
let db: ReturnType<typeof createMethods>;
let identity: ReturnType<typeof createChannelIdentityService>;
let mode: 'shared' | 'per_user';
let replyUpdate: jest.Mock<Promise<void>, []>;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  await mongoose.models.ChannelIdentity.init();
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.ChannelIdentity.deleteMany({});
    await mongoose.models.AgentChannel.deleteMany({});
  });
  mode = 'per_user';
  await tenantStorage.run({ tenantId }, () =>
    db.createAgentChannel({
      channelId: 'channel-a',
      agentId: 'agent-a',
      createdBy: 'user-a',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'rev-1',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT' },
    }),
  );
  const channelHandlers = createChannelHandlers({
    db,
    serviceToken: () => serviceToken,
    config: async () => ({ enabled: true }),
    getAgent: async () => ({ id: 'agent-a' }),
    verifySlackToken: async () => null,
    logError: () => {},
  });
  replyUpdate = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
  identity = createChannelIdentityService({
    reply: {
      encrypt: async (url) => Buffer.from(url).toString('base64'),
      decrypt: async (ciphertext) => Buffer.from(ciphertext, 'base64').toString(),
      update: replyUpdate,
      onError: jest.fn(),
    },
    storage: createChannelIdentityStorage(mongoose),
    verifyLinkAccount: async () => true,
    channelIsCurrent: async (actor) => {
      const channel = await db.getAgentChannel(actor.channelId);
      return (
        channel?.status === 'active' &&
        channel.revision === actor.channelRevision &&
        channel.agentId === actor.agentId &&
        channel.slack?.teamId === actor.teamId
      );
    },
    canUse: async (_actor, userId) =>
      ['user-a', 'user-b'].includes(userId) && (mode === 'per_user' || userId === 'user-a'),
    publicBaseUrl: 'http://127.0.0.1:3088',
    ticketLifetimeMs: 60000,
    linkLifetimeMs: 600000,
  });
  readSlackProfile.mockReset();
  readSlackProfile.mockResolvedValue({});
  discord.preview.mockReset();
  discord.accept.mockReset();
  const handlers = createChannelIdentityHandlers({
    identity,
    guard: channelHandlers.service,
    discord,
    readSlackProfile,
  });
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.get('x-test-user'))
      Object.assign(req, {
        user: {
          id: req.get('x-test-user'),
          tenantId: req.get('x-test-user-tenant') ?? tenantId,
          name: req.get('x-test-name') ?? 'Account name',
          email: 'private@example.com',
        },
      });
    tenantStorage.run({ tenantId: req.get('x-test-tenant') ?? tenantId }, () => next());
  });
  const sameOrigin = createSameOriginGuard({ trustedOrigins: [] });
  app.post('/links/preview', sameOrigin, handlers.preview);
  app.post('/links/accept', sameOrigin, handlers.accept);
  app.get('/links', handlers.list);
  app.delete('/links/:linkId', sameOrigin, handlers.revoke);
  app.get('/service/:channelId/identity/:externalUserId', handlers.inspectActor);
  app.post('/service/:channelId/identity/:externalUserId/ticket', handlers.issue);
  app.post('/service/:channelId/identity/:externalUserId/confirm', handlers.confirm);
  app.post('/service/:channelId/identity/:externalUserId/reply', handlers.reply);
});
const svc = (path: string) =>
  request(app)
    .post(path)
    .set('Authorization', `Bearer ${serviceToken}`)
    .set('x-tenant-id', tenantId);
const browser = (path: string, user = 'user-a') =>
  request(app).post(path).set('x-test-user', user).set('Sec-Fetch-Site', 'same-origin');
async function accepted(user = 'user-a') {
  const issued = await svc('/service/channel-a/identity/U1/ticket').send({}).expect(200);
  const ticket = new URL(issued.body.value.url).hash.slice(1);
  const preview = await browser('/links/preview', user).send({ ticket }).expect(200);
  const accept = await browser('/links/accept', user)
    .send({ ticket, revision: preview.body.value.revision })
    .expect(200);
  return { ticket, accepted: accept.body.value, issued: issued.body.value };
}

test('HTTP acceptance plus verified actor confirmation activates without exposing credentials or internal user ID', async () => {
  const { accepted: link } = await accepted();
  const confirmed = await svc('/service/channel-a/identity/U1/confirm')
    .send({ linkId: link.linkId, revision: link.revision })
    .expect(200);
  expect(confirmed.body).toMatchObject({
    ok: true,
    value: { state: 'active', accountLabel: 'Account name' },
  });
  expect(JSON.stringify(confirmed.body)).not.toMatch(
    /private@example.com|userId|apiKey|accessToken/,
  );
  const list = await request(app).get('/links').set('x-test-user', 'user-a').expect(200);
  expect(list.headers['cache-control']).toBe('no-store');
  expect(list.body).toHaveLength(1);
  await request(app).get('/links/accept').expect(404);
  await browser('/links/confirm')
    .send({ linkId: link.linkId, revision: link.revision })
    .expect(404);
});

test('the page that links an account names the Slack account, and works without a name', async () => {
  const issued = await svc('/service/channel-a/identity/U1/ticket').send({}).expect(200);
  const ticket = new URL(issued.body.value.url).hash.slice(1);
  readSlackProfile.mockResolvedValueOnce({ name: 'Ada', email: 'ada@example.test' });
  const named = await browser('/links/preview').send({ ticket }).expect(200);
  expect(named.body.value).toMatchObject({
    state: 'pending',
    actorName: 'Ada',
    emailMatches: false,
  });
  expect(JSON.stringify(named.body)).not.toMatch(/ada@example|private@example/);
  readSlackProfile.mockResolvedValueOnce({ email: ' Private@Example.com' });
  const same = await browser('/links/preview').send({ ticket }).expect(200);
  expect(same.body.value).toMatchObject({ emailMatches: true });
  expect(JSON.stringify(same.body)).not.toMatch(/private@example/i);
  expect(readSlackProfile).toHaveBeenCalledWith(
    { channelId: 'channel-a', revision: 'rev-1' },
    'U1',
  );

  readSlackProfile.mockResolvedValueOnce({ missing: 'missing_scope' });
  const unnamed = await browser('/links/preview').send({ ticket }).expect(200);
  expect(unnamed.body.value).toMatchObject({ state: 'pending', requiresSlackReconnect: true });
  expect(unnamed.body.value).not.toHaveProperty('actorName');
  expect(unnamed.body.value).not.toHaveProperty('emailMatches');

  readSlackProfile.mockClear();
  await browser('/links/preview', 'stranger').send({ ticket }).expect(200);
  expect(readSlackProfile).not.toHaveBeenCalled();
});

test('HTTP B cannot confirm a forwarded A ticket and never receives A links', async () => {
  const { accepted: link } = await accepted('user-b');
  const denied = await svc('/service/channel-a/identity/U2/confirm')
    .send({ linkId: link.linkId, revision: link.revision })
    .expect(200);
  expect(denied.body).toEqual({ ok: false, error: { code: 'forbidden' } });
  const actorB = await request(app)
    .get('/service/channel-a/identity/U2')
    .set('Authorization', `Bearer ${serviceToken}`)
    .set('x-tenant-id', tenantId)
    .expect(200);
  expect(actorB.body).toEqual({ ok: true, value: null });
  const accountA = await request(app).get('/links').set('x-test-user', 'user-a').expect(200);
  expect(accountA.body).toEqual([]);
});

test('shared owner-only policy rejects B browser account instead of inheriting creator authority', async () => {
  mode = 'shared';
  const issued = await svc('/service/channel-a/identity/U2/ticket').send({}).expect(200);
  const ticket = new URL(issued.body.value.url).hash.slice(1);
  const denied = await browser('/links/preview', 'user-b').send({ ticket }).expect(200);
  expect(denied.body).toEqual({ ok: false, error: { code: 'forbidden' } });
});

test('requires service auth and authenticated same-tenant browser; rejects cross-site writes and injected identity fields', async () => {
  const unauthenticated = await request(app)
    .post('/service/channel-a/identity/U1/ticket')
    .send({})
    .expect(401);
  expect(unauthenticated.body).toEqual({ error: 'invalid_service_auth' });
  await svc('/service/channel-a/identity/U1/ticket')
    .set('x-tenant-id', 'tenant-b')
    .send({})
    .expect(404);
  await svc('/service/channel-a/identity/U1/ticket').send({ userId: 'user-a' }).expect(400);
  await request(app).get('/links').expect(401);
  await request(app)
    .get('/links')
    .set('x-test-user', 'user-a')
    .set('x-test-user-tenant', 'tenant-b')
    .expect(403);
  const { ticket, accepted: link } = await accepted();
  await browser('/links/accept')
    .set('Sec-Fetch-Site', 'cross-site')
    .set('Origin', 'https://evil.invalid')
    .send({ ticket, revision: link.revision })
    .expect(403);
  await browser('/links/accept')
    .send({ ticket, revision: link.revision, userId: 'user-b' })
    .expect(400);
  await request(app)
    .delete(`/links/${link.linkId}`)
    .set('x-test-user', 'user-a')
    .set('Sec-Fetch-Site', 'cross-site')
    .send({ revision: link.revision })
    .expect(403);
});

test.each(['', 'private@example.test'])(
  'never exports internal principal IDs for an unsafe account name: %s',
  async (name) => {
    const issued = await svc('/service/channel-a/identity/U1/ticket').send({}).expect(200);
    const ticket = new URL(issued.body.value.url).hash.slice(1);
    const preview = await browser('/links/preview').send({ ticket }).expect(200);
    await browser('/links/accept')
      .set('x-test-name', name)
      .send({ ticket, revision: preview.body.value.revision })
      .expect(200);
    const inspected = await request(app)
      .get('/service/channel-a/identity/U1')
      .set('Authorization', `Bearer ${serviceToken}`)
      .set('x-tenant-id', tenantId)
      .expect(200);
    expect(inspected.body.value.accountLabel).toBe('Linked account');
    expect(JSON.stringify(inspected.body)).not.toMatch(/user-a|private@example/);
  },
);

test('lets an owner withdraw existing consent after the channel is disabled', async () => {
  const { accepted: link } = await accepted();
  const confirmed = await svc('/service/channel-a/identity/U1/confirm')
    .send({ linkId: link.linkId, revision: link.revision })
    .expect(200);
  const active = confirmed.body.value;
  await tenantStorage.run({ tenantId }, () =>
    db.updateAgentChannel(
      'channel-a',
      'user-a',
      { status: 'disabled', revision: 'disabled-revision' },
      'active',
      'rev-1',
    ),
  );
  const links = await request(app).get('/links').set('x-test-user', 'user-a').expect(200);
  expect(links.body[0].state).toBe('unavailable');
  const result = await request(app)
    .delete(`/links/${active.linkId}`)
    .set('x-test-user', 'user-a')
    .set('Sec-Fetch-Site', 'same-origin')
    .send({ revision: active.revision })
    .expect(200);
  expect(result.body).toMatchObject({ ok: true, value: { state: 'revoked' } });
  await tenantStorage.run({ tenantId }, async () => {
    await db.updateAgentChannel(
      'channel-a',
      'user-a',
      { status: 'active', revision: 'rev-1' },
      'disabled',
      'disabled-revision',
    );
    expect(
      await identity.resolve({
        tenantId,
        channelId: 'channel-a',
        channelRevision: 'rev-1',
        agentId: 'agent-a',
        teamId: 'T1',
        appId: 'A1',
        externalUserId: 'U1',
      }),
    ).toMatchObject({ ok: false, error: { code: 'revoked' } });
  });
});

test('acknowledges registered Slack callbacks before a slow outbound message update settles', async () => {
  const { issued } = await accepted();
  let release!: () => void;
  let started!: () => void;
  let finished!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const settled = new Promise<void>((resolve) => {
    finished = resolve;
  });
  let completed = false;
  replyUpdate.mockImplementationOnce(async () => {
    started();
    await waiting;
    completed = true;
    finished();
  });
  try {
    const response = await svc('/service/channel-a/identity/U1/reply')
      .send({
        linkId: issued.linkId,
        attempt: issued.attempt,
        responseUrl: 'https://hooks.slack.com/actions/T1/B1/secret',
      })
      .expect(200);
    expect(response.body).toEqual({ ok: true, value: null });
    await entered;
    expect(completed).toBe(false);
  } finally {
    release();
  }
  await settled;
});

test('rejects a malformed Discord acceptance revision at the HTTP boundary', async () => {
  const result = await browser('/links/accept')
    .send({ ticket: 'discord.' + 'A'.repeat(43), revision: 'invalid' })
    .expect(400);
  expect(result.body).toEqual({ ok: false, error: { code: 'invalid_ticket' } });
});

test('routes Discord preview and acceptance to the authenticated account and sanitizes outages', async () => {
  const ticket = 'discord.' + 'A'.repeat(43);
  const revision = '4c5f9871-563f-465a-9630-e9c9b5b4b1f1';
  const actor = { userId: 'user-a', name: 'Account name' };
  const value = {
    provider: 'discord' as const,
    state: 'pending' as const,
    revision,
    expiresAtMs: Date.now() + 60000,
    accountLabel: actor.name,
    scopeType: 'channel' as const,
    authMode: 'oauth' as const,
    workspaceName: 'Guild',
  };
  discord.preview.mockResolvedValueOnce({ ok: true, value });
  await browser('/links/preview').send({ ticket }).expect(200, { ok: true, value });
  expect(discord.preview).toHaveBeenLastCalledWith(actor, ticket.slice(8));
  expect(discord.accept).not.toHaveBeenCalled();
  const accepted = {
    ...value,
    state: 'accepted' as const,
    nextStep: 'oauth_redirect' as const,
    redirectUrl: 'https://discord.com/oauth2/authorize?state=s',
  };
  discord.accept.mockImplementationOnce(async (_req, res) => {
    res.cookie('discord_link', 'signed');
    return { ok: true, value: accepted };
  });
  const response = await browser('/links/accept')
    .send({ ticket, revision })
    .expect(200, { ok: true, value: accepted });
  expect(response.headers['set-cookie']).toEqual([expect.stringMatching(/^discord_link=signed/)]);
  expect(discord.accept).toHaveBeenLastCalledWith(
    expect.objectContaining({ body: { ticket, revision } }),
    expect.anything(),
    actor,
    ticket.slice(8),
    revision,
  );
  discord.accept.mockResolvedValueOnce({ ok: false, error: { code: 'reauthenticate' } });
  await browser('/links/accept')
    .send({ ticket, revision })
    .expect(200, { ok: false, error: { code: 'reauthenticate' } });
  discord.accept.mockRejectedValueOnce(new Error('private credential material'));
  await browser('/links/accept')
    .send({ ticket, revision })
    .expect(503, { ok: false, error: { code: 'unavailable' } });
  expect(discord.preview).toHaveBeenCalledTimes(1);
});

test('accepts actorHandle and pendingPrompt on ticket issuance, rejects actor mismatch, and hides prompt text from browser preview', async () => {
  await svc('/service/channel-a/identity/U1/ticket')
    .send({
      pendingPrompt: {
        eventId: 'EvBad',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1.0',
        externalMessageKey: 'C1:1.0',
        actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U2' },
        input: 'spoofed actor prompt',
      },
    })
    .expect(400);

  const issued = await svc('/service/channel-a/identity/U1/ticket')
    .send({
      actorHandle: '@alice',
      originExternalChannelId: 'C01234567',
      pendingPrompt: {
        eventId: 'EvGood',
        externalChannelId: 'C01234567',
        externalThreadKey: 'C01234567:1.0',
        externalMessageKey: 'C01234567:1.0',
        actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
        input: 'private first message',
      },
    })
    .expect(200);
  const ticket = new URL(issued.body.value.url).hash.slice(1);
  const preview = await browser('/links/preview', 'user-a').send({ ticket }).expect(200);
  expect(preview.body.value).toMatchObject({
    scope: 'workspace',
    actorHandle: 'alice',
    originExternalChannelId: 'C01234567',
    hasPendingPrompt: true,
  });
  expect(JSON.stringify(preview.body)).not.toContain('private first message');

  const accepted = await browser('/links/accept', 'user-a')
    .send({ ticket, revision: preview.body.value.revision })
    .expect(200);
  const confirmed = await svc('/service/channel-a/identity/U1/confirm')
    .send({
      linkId: accepted.body.value.linkId,
      revision: accepted.body.value.revision,
      actorHandle: 'alice.updated',
    })
    .expect(200);
  expect(confirmed.body).toMatchObject({
    ok: true,
    value: { state: 'active', scope: 'workspace', actorHandle: 'alice.updated' },
  });
});
