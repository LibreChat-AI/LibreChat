import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { FileSources, Permissions, PermissionBits, PermissionTypes } from 'librechat-data-provider';
import {
  logger,
  createModels,
  createMethods,
  createChannelIdentityStorage,
  createChannelRunStorage,
  createResponseStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import type { IUser, ChannelRunRecord } from '@librechat/data-schemas';
import type { ChannelIdentityResult } from 'librechat-data-provider';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import {
  createSlackProfileReader,
  SLACK_NAME_CACHE_MS,
  SLACK_PROFILE_CACHE_MS,
} from './slackProfile';
import { createChannelAuthority, channelExternalIdentity } from './authority';
import { createOpenIDRefreshFlightService } from '~/auth/openid/flight';
import { createBackgroundSignInHost } from '~/auth/background/host';
import { createChannelResponseCredentials } from './credentials';
import { readUpstreamTokens } from '~/auth/openid/upstream';

/** The real cipher needs a key when its module loads. Everything else here is real. */
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: async (value: string) => value,
  decryptV2: async (value: string) => value,
}));

/**
 * Who a channel message's run may act for with a stored sign-in: real channel, link, run and key
 * records, through the handler that gives a run its tokens. Only Slack and the identity provider
 * are stand-ins.
 */
const tenantId = 'sign-in-test';
const issuer = 'https://issuer.example.test';
const plain = async (text: string) => text;
const scope = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const value = <T>(result: ChannelIdentityResult<T>): T => {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
};

let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
let authority: ReturnType<typeof createChannelAuthority>;
let storage: ReturnType<typeof createChannelRunStorage>;
let host: ReturnType<typeof createBackgroundSignInHost>;
let owner: IUser;
let enabled: boolean;
let requireEmailMatch: boolean;
let clock: number;
/** What Slack answers about `U2`, the person who writes in the channel. */
let slackUser: object;
let slackAnswer: object | undefined;
const slack = jest.fn<Promise<Response>, [string, RequestInit]>();
let warn: jest.SpyInstance;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  storage = createChannelRunStorage(mongoose);
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await runAsSystem(() =>
    Promise.all(
      [
        'User',
        'Role',
        'Token',
        'AgentApiKey',
        'AgentChannel',
        'ChannelIdentity',
        'ChannelRun',
        'ChannelLane',
      ].map((name) => mongoose.models[name].deleteMany({})),
    ),
  );
  clock = Date.now();
  enabled = true;
  requireEmailMatch = false;
  slackAnswer = undefined;
  slackUser = {
    id: 'U2',
    team_id: 'T1',
    is_email_confirmed: true,
    profile: { email: 'Owner@Example.test ', real_name: 'Owner' },
  };
  slack.mockReset();
  slack.mockImplementation(
    async () => new Response(JSON.stringify(slackAnswer ?? { ok: true, user: slackUser })),
  );
  /** Set for each test: the configuration restores every spy between them. */
  warn = jest.spyOn(logger, 'warn');
  await scope(async () => {
    [owner] = await mongoose.models.User.create([
      {
        tenantId,
        role: 'USER',
        name: 'Owner',
        provider: 'openid',
        openidId: 'subject',
        openidIssuer: issuer,
        email: 'owner@example.test',
        emailVerified: true,
      },
    ]);
    await mongoose.models.Role.create({
      name: 'USER',
      permissions: {
        [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
        [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
      },
    });
    await db.createAgentChannel({
      tenantId,
      channelId: 'channel',
      agentId: 'agent',
      createdBy: String(owner._id),
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'channel-revision',
      encryptedBotToken: 'xoxb-test',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT', appIdVerified: true },
    });
  });
  authority = createChannelAuthority({
    channels: db,
    identityStorage: createChannelIdentityStorage(mongoose),
    findUser: (id) => db.findUser({ _id: id }),
    readSlackProfile: async () => ({ email: 'owner@example.test' }),
    getRole: (name) => db.getRoleByName(name),
    getConfig: async () => ({ enabled: true }),
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
    enrollmentRequired: () => false,
    getAgentPermissions: async () => PermissionBits.VIEW,
    publicBaseUrl: 'https://chat.example.test',
    runStorage: storage,
    requireSignIn: (...run) => host.requireInChannel(...run),
  });
  host = createBackgroundSignInHost({
    methods: db,
    readChannelRun: storage.read,
    readSlackProfile: createSlackProfileReader({
      channels: db,
      decrypt: plain,
      fetch: slack,
      now: () => clock,
    }),
    getAppConfig: async () => ({
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      backgroundSignIn: {
        enabled,
        maxAgeDays: 30,
        idleDays: 14,
        runs: ['channels'],
        requireEmailMatch,
      },
    }),
    flights: createOpenIDRefreshFlightService({
      db,
      logger: { warn: jest.fn() },
      encrypt: plain,
      decrypt: plain,
    }),
    provider: {
      issuer: () => issuer,
      authorizationUrl: async ({ state }) => `${issuer}/authorize?state=${state}`,
      exchange: async () => ({
        issuer,
        subject: 'subject',
        accessToken: 'stored-token',
        refreshToken: 'stored-refresh',
        expiresAt: Date.now() + 60 * 60 * 1000,
      }),
      refresh: jest.fn(),
      revoke: jest.fn(),
    },
    flowSecret: 'secret',
    getLogin: () => ({ redirectUri: 'https://chat.example.test/oauth/openid/callback' }),
    clientUrl: 'https://chat.example.test',
  });
});

/** The owner stores a sign-in of their own, through the routes a browser uses. */
async function storeSignIn() {
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    const [, flow] = (req.headers.cookie ?? '').split('background_sign_in=');
    Object.assign(req, { cookies: flow ? { background_sign_in: flow } : {} });
    tenantStorage.run({ tenantId }, next);
  });
  app.post('/start', (req, res) => void host.start(Object.assign(req, { user: owner }), res));
  app.get('/oauth/openid/callback', (req, res, next) => void host.callback(req, res, next));
  const started = await request(app).post('/start').send({ returnTo: '/' }).expect(200);
  const [cookie] = started.get('Set-Cookie') ?? [];
  const state = new URL(started.body.url).searchParams.get('state');
  const done = await request(app)
    .get(`/oauth/openid/callback?code=c&state=${state}`)
    .set('Cookie', pairOf(cookie));
  expect(done.get('Location')).toContain('background_sign_in=connected');
}

const pairOf = (header: string) => decodeURIComponent(header.split(';')[0]);

/** `U2` asks the bot for a link and the owner accepts it. Then `U2` writes a message. */
async function messageFromOther(): Promise<ChannelRunRecord> {
  const channel = (await db.getAgentChannelMetadata('channel'))!;
  const identity = channelExternalIdentity(channel, 'U2');
  const actor = { teamId: 'T1', appId: 'A1', externalUserId: 'U2' };
  if (!(await authority.resolvePrincipal(channel, actor))) {
    const principal = { userId: String(owner._id), tenantId, accountLabel: 'Owner' };
    const secret = new URL(value(await authority.identity.issue(identity)).url).hash.slice(1);
    const preview = value(await authority.identity.preview(principal, secret));
    const accepted = value(await authority.identity.accept(principal, secret, preview.revision));
    value(await authority.identity.confirm(identity, accepted.linkId, accepted.revision));
  }
  const linked = await authority.resolvePrincipal(channel, actor);
  if (!linked) throw new Error('The link does not work');
  const { run } = await storage.admit(
    {
      tenantId,
      channelId: 'channel',
      agentId: 'agent',
      principal: linked,
      admission: {
        actor,
        eventId: 'Ev1',
        input: 'Read my mail',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1.1',
        externalMessageKey: 'C1:1.1',
      },
    },
    Date.now(),
  );
  const claimed = (await storage.claim(tenantId, 'channel', 'worker', Date.now(), 60_000))!;
  expect(claimed.runId).toBe(run.runId);
  const fence = { runId: run.runId, owner: 'worker', epoch: claimed.leaseEpoch };
  return storage.prepareExecution(tenantId, fence, Date.now());
}

/** Starts the run with the key the gateway gets for it, and goes on inside it with `later`. */
async function start(run: ChannelRunRecord, later?: (ask: UpstreamTokenProvider) => Promise<void>) {
  const saved = await storage.read(tenantId, 'channel', run.runId);
  if (!saved?.execution?.apiKeyId)
    await createChannelResponseCredentials({
      storage,
      encrypt: plain,
      decrypt: plain,
      createKey: db.createAgentApiKey,
      getKey: db.getAgentApiKeyById,
      deleteKey: db.deleteAgentApiKey,
      getChannel: db.getAgentChannelMetadata,
      resolvePrincipal: authority.resolvePrincipal,
      responses: createResponseStorage(mongoose),
      lifetimeMs: async () => 60_000,
    }).provision(run);
  const ready = await storage.read(tenantId, 'channel', run.runId);
  const user: IUser = (await db.getUserById(String(owner._id)))!;
  const identity = { user, apiKeyId: ready?.execution?.apiKeyId, apiKeyBound: true };
  const app = express();
  app.use((_req, _res, next) => tenantStorage.run({ tenantId }, next));
  app.post(
    '/run',
    (req, res, next) => void host.attach(Object.assign(req, identity), res, next),
    async (req, res) => {
      const ask = readUpstreamTokens(req, user);
      const token = user.federatedTokens?.access_token ?? null;
      try {
        if (ask) await later?.(ask);
        res.json({ token, bound: ask != null, last: user.federatedTokens?.access_token ?? null });
      } catch (error) {
        res.status(500).json({ failure: String(error) });
      }
    },
  );
  const { body } = await request(app).post('/run');
  return body;
}

const withToken = { token: 'stored-token', bound: true, last: 'stored-token' };
const without = { token: null, bound: false, last: null };
const share = () =>
  scope(() => db.updateAgentChannel('channel', String(owner._id), { credentialMode: 'shared' }));

it('runs the question held during linking only for somebody who has signed in', () =>
  scope(async () => {
    const link = async (externalUserId: string) => {
      const channel = (await db.getAgentChannelMetadata('channel'))!;
      const identity = channelExternalIdentity(channel, externalUserId);
      const principal = { userId: String(owner._id), tenantId, accountLabel: 'Owner' };
      const pendingPrompt = {
        channelId: 'channel',
        agentId: 'agent',
        channelRevision: 'channel-revision',
        actor: { teamId: 'T1', appId: 'A1', externalUserId },
        eventId: `Ev-${externalUserId}`,
        input: 'Read my mail',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1.1',
        externalMessageKey: 'C1:1.1',
      };
      const issued = value(await authority.identity.issue(identity, { pendingPrompt }));
      const secret = new URL(issued.url).hash.slice(1);
      const preview = value(await authority.identity.preview(principal, secret));
      const accepted = value(await authority.identity.accept(principal, secret, preview.revision));
      return value(await authority.identity.confirm(identity, accepted.linkId, accepted.revision));
    };
    expect((await link('U2')).replayed).not.toBe(true);
    const channel = (await db.getAgentChannelMetadata('channel'))!;
    const actor = { teamId: 'T1', appId: 'A1', externalUserId: 'U2' };
    expect(await authority.resolvePrincipal(channel, actor)).not.toBeNull();
    expect(await mongoose.models.ChannelRun.countDocuments({})).toBe(0);

    await storeSignIn();
    expect((await link('U3')).replayed).toBe(true);
    const runs = await mongoose.models.ChannelRun.find({}).lean<ChannelRunRecord[]>();
    expect(runs.map((run) => run.admission.eventId)).toEqual(['Ev-U3']);
  }));

it('never gives the sign-in of a shared channel’s owner to a message of somebody else', () =>
  scope(async () => {
    await storeSignIn();
    /** The same message where everyone acts as themselves, so the refusal below means something. */
    expect(await start(await messageFromOther())).toEqual(withToken);

    await mongoose.models.ChannelRun.deleteMany({});
    await mongoose.models.ChannelLane.deleteMany({});
    await share();
    const run = await messageFromOther();
    expect(run.principal.userId).toBe(String(owner._id));
    expect(run.admission.actor.externalUserId).toBe('U2');
    expect(await start(run)).toEqual(without);
    expect(slack).not.toHaveBeenCalled();
  }));

it('stops giving it to a run whose channel becomes shared meanwhile', () =>
  scope(async () => {
    await storeSignIn();
    const body = await start(await messageFromOther(), async (ask) => {
      expect(await ask()).toMatchObject({ access_token: 'stored-token' });
      await share();
      await expect(ask()).rejects.toMatchObject({ reason: 'not_eligible' });
      await expect(ask({ forceRefresh: true })).rejects.toMatchObject({ reason: 'not_eligible' });
    });
    expect(body).toEqual({ ...withToken, last: null });
  }));

it.each<[string, () => Promise<unknown>]>([
  ['signs out', () => host.signOut(owner, async () => undefined)],
  ['removes a link', () => host.revokeById(String(owner._id), 'unlinked')],
])('brings back no sign-in of a user who %s while this is off', (_name, leave) =>
  scope(async () => {
    await storeSignIn();
    const run = await messageFromOther();
    expect(await start(run)).toEqual(withToken);

    enabled = false;
    await leave();
    enabled = true;
    expect(await mongoose.models.Token.countDocuments()).toBe(0);
    expect(await start(run)).toMatchObject({ error: { reason: 'missing' } });
  }),
);

describe('matching emails', () => {
  const requires = async () => {
    const channel = (await db.getAgentChannelMetadata('channel'))!;
    return host.requireInChannel(channel, 'U2', String(owner._id));
  };

  it('asks Slack nothing while the setting is off', () =>
    scope(async () => {
      slackUser = {};
      await expect(requires()).rejects.toMatchObject({ reason: 'missing' });
      await storeSignIn();
      expect(await start(await messageFromOther())).toEqual(withToken);
      expect(slack).not.toHaveBeenCalled();
    }));

  it('gives the sign-in to the same person, and asks Slack once', () =>
    scope(async () => {
      requireEmailMatch = true;
      await expect(requires()).rejects.toMatchObject({ reason: 'missing' });
      await storeSignIn();
      await expect(requires()).resolves.toBeUndefined();
      expect(await start(await messageFromOther())).toEqual(withToken);

      expect(slack).toHaveBeenCalledTimes(1);
      const [url, init] = slack.mock.calls[0];
      expect(url).toBe('https://slack.com/api/users.info');
      expect(String(init.body)).toBe('user=U2');
      expect(init.headers).toEqual({ Authorization: 'Bearer xoxb-test' });
    }));

  it('lets a person with another email go on without it, and logs only ids', () =>
    scope(async () => {
      requireEmailMatch = true;
      slackUser = { ...slackUser, profile: { email: 'other@example.test' } };
      await expect(requires()).resolves.toBeUndefined();
      await storeSignIn();
      expect(await start(await messageFromOther())).toEqual(without);

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('without the stored sign-in'), {
        userId: String(owner._id),
        channelId: 'channel',
        externalUserId: 'U2',
        reason: 'email_mismatch',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('@');
    }));

  it.each<[string, { user?: object; answer?: object }]>([
    ['missing_scope', { answer: { ok: false, error: 'missing_scope' } }],
    ['no_email', { user: { profile: { real_name: 'Owner' } } }],
    ['unconfirmed', { user: { is_email_confirmed: false } }],
    ['unconfirmed', { user: { is_email_confirmed: undefined } }],
    ['guest', { user: { is_restricted: true } }],
    ['guest', { user: { is_ultra_restricted: true } }],
    ['not_a_person', { user: { is_bot: true } }],
    ['not_a_person', { user: { deleted: true } }],
    ['other_workspace', { user: { team_id: 'T2' } }],
    ['other_workspace', { user: { is_stranger: true } }],
    ['other_account', { user: { id: 'U9' } }],
    ['slack_unavailable', { answer: { surprise: true } }],
  ])('goes on without it when the email cannot be trusted: %s', (reason, { user, answer }) =>
    scope(async () => {
      requireEmailMatch = true;
      slackAnswer = answer;
      slackUser = { ...slackUser, ...user };
      await storeSignIn();
      expect(await start(await messageFromOther())).toEqual(without);
      expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ reason }));
    }),
  );

  it('does the same when Slack does not answer, and recovers with it', () =>
    scope(async () => {
      requireEmailMatch = true;
      await storeSignIn();
      const run = await messageFromOther();
      slack.mockRejectedValueOnce(new Error('network down'));
      expect(await start(run)).toEqual(without);
      expect(await start(run)).toEqual(withToken);
    }));

  it('asks Slack again soon for an email it left out, and not for every look at the name', () =>
    scope(async () => {
      requireEmailMatch = true;
      await storeSignIn();
      slackUser = { ...slackUser, profile: { real_name: 'Owner' } };
      const run = await messageFromOther();
      expect(await start(run)).toEqual(without);
      slackUser = { ...slackUser, profile: { email: 'owner@example.test', real_name: 'Owner' } };
      expect(await start(run)).toEqual(without);
      expect(slack).toHaveBeenCalledTimes(1);
      clock += SLACK_NAME_CACHE_MS;
      expect(await start(run)).toEqual(withToken);
    }));

  it.each([
    ['Asia/Tokyo', 'Asia/Tokyo'],
    ['Nowhere/Town', undefined],
    [null, undefined],
  ])('reads the time zone %s as %s', (tz, timezone) =>
    scope(async () => {
      slackUser = { id: 'U2', team_id: 'T1', tz };
      const read = createSlackProfileReader({ channels: db, decrypt: plain, fetch: slack });
      expect((await read({ channelId: 'channel', revision: 'one' }, 'U2')).timezone).toBe(timezone);
    }),
  );

  it('accepts a member of an organization-wide workspace', () =>
    scope(async () => {
      requireEmailMatch = true;
      slackUser = { ...slackUser, team_id: 'T9', enterprise_user: { id: 'W2', teams: ['T1'] } };
      await storeSignIn();
      expect(await start(await messageFromOther())).toEqual(withToken);
    }));

  it('notices an account email that changed after linking, during the run too', () =>
    scope(async () => {
      requireEmailMatch = true;
      await storeSignIn();
      const run = await messageFromOther();
      const body = await start(run, async (ask) => {
        await ask();
        await scope(async () => {
          await mongoose.models.User.updateOne({ _id: owner._id }, { email: 'new@example.test' });
        });
        await expect(ask()).rejects.toMatchObject({ reason: 'not_eligible' });
      });
      expect(body).toEqual({ ...withToken, last: null });
      expect(await start(run)).toEqual(without);
    }));

  it('notices a Slack email that changed after linking once its short memory ends', () =>
    scope(async () => {
      requireEmailMatch = true;
      await storeSignIn();
      const run = await messageFromOther();
      expect(await start(run)).toEqual(withToken);
      slackUser = { ...slackUser, profile: { email: 'other@example.test' } };
      clock += SLACK_PROFILE_CACHE_MS;
      expect(await start(run)).toEqual(without);
    }));
});
