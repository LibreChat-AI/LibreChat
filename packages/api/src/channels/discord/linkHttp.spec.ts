import '~/mcp/registry/__tests__/helpers/setupCredsEnv';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import mongoose from 'mongoose';
import { channelConfigSchema } from 'librechat-data-provider';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  createDiscordApplicationLookup,
  createDiscordAdmissionLookup,
  createDiscordBindingStorage,
  createDiscordGuildStorage,
  createDiscordDirectoryStorage,
  createDiscordInstallStorage,
  createDiscordBrowserSessionStorage,
  hashToken,
  tenantStorage,
} from '@librechat/data-schemas';
import { accessToken, createLinkFixture, digest, ids } from './link.helper';
import { createDiscordLinkRuntime, DISCORD_LINK_COOKIE } from './linkHttp';
import { preAuthTenantMiddleware } from '~/middleware/preAuthTenant';
import { createDiscordManagementRuntime } from './runtime';
import { DISCORD_MANAGEMENT_PATH } from './http';
import { setOAuthSession } from '~/oauth/csrf';

describe.each(['standalone', 'replica set'])('Discord account link HTTP on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const tenantId = 'link-http';
  const secret = 'private-jwt-secret-for-discord-link-tests';
  const publicBaseUrl = 'https://api.example/base';
  const clientBaseUrl = 'https://chat.example';
  const refreshToken = 'private-refresh-token';
  const base = DISCORD_MANAGEMENT_PATH;
  const result = 'https://chat.example/channels/link/result?provider=discord&';
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  let models: ReturnType<typeof createModels>;
  let f: Awaited<ReturnType<typeof createLinkFixture>>;
  let app: express.Express;
  let callbackUser: string | undefined;
  let count = 0;
  /** Every response body and redirect the browser saw, checked for leaked secrets. */
  let seen: string[];
  const logError = jest.fn();
  const previous = {
    JWT_SECRET: process.env.JWT_SECRET,
    DOMAIN_SERVER: process.env.DOMAIN_SERVER,
    SESSION_COOKIE_SECURE: process.env.SESSION_COOKIE_SECURE,
    TRUST_TENANT_HEADER: process.env.TRUST_TENANT_HEADER,
  };
  const cookies = (res: request.Response): string[] => {
    const header = res.headers['set-cookie'];
    return (Array.isArray(header) ? header : [header])
      .filter(Boolean)
      .map((value: string) => value.split(';')[0]);
  };
  const record = (res: request.Response) => {
    seen.push(JSON.stringify(res.body), res.text ?? '', String(res.headers.location ?? ''));
    return res;
  };

  async function accept(cookie = `refreshToken=${refreshToken}`, replace = false) {
    const ticket = String(++count).padStart(43, 't');
    const row = await f.issue(ticket, { replace });
    const response = record(
      await request(app)
        .post('/links/accept')
        .set('x-test-user', f.userId)
        .set('Cookie', cookie)
        .send({ ticket, revision: row.revision })
        .expect(200),
    );
    const sent = cookies(response);
    const redirect = response.body.value?.redirectUrl;
    const state = redirect ? (new URL(redirect).searchParams.get('state') ?? '') : '';
    const flowId = digest(state);
    const link = sent.find((item) => item.startsWith(DISCORD_LINK_COOKIE + flowId + '='));
    const claims = link ? jwt.decode(link.split('=')[1]) : null;
    return { response, sent, state, flowId, claims, headers: response.headers['set-cookie'] };
  }
  /** Every callback ends in a redirect, success or not. */
  const callback = async (state: string, sent: string[]) =>
    record(
      await request(app)
        .get(`${base}/oauth/callback`)
        .query({ state, code: 'private-one-time-code', iss: 'https://discord.com' })
        .set('Cookie', sent)
        .expect(302),
    );
  const consent = () => f.row().then((row) => row?.state);

  beforeAll(async () => {
    process.env.JWT_SECRET = secret;
    process.env.DOMAIN_SERVER = publicBaseUrl;
    process.env.SESSION_COOKIE_SECURE = 'true';
    process.env.TRUST_TENANT_HEADER = 'true';
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    models = createModels(db);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  beforeEach(async () => {
    for (const collection of Object.values(db.connection.collections))
      await collection.deleteMany({});
    f = await createLinkFixture(db, tenantId);
    await f.scoped(async () => {
      await models.Session.create({
        user: f.userId,
        tenantId,
        refreshTokenHash: await hashToken(refreshToken),
        expiration: new Date(Date.now() + 3600000),
      });
    });
    seen = [];
    callbackUser = undefined;
    logError.mockClear();
    const browserSessions = createDiscordBrowserSessionStorage(db);
    const link = createDiscordLinkRuntime({
      ...f.deps,
      security: createDiscordApplicationLookup(db),
      admission: createDiscordAdmissionLookup(db),
      bindings: createDiscordBindingStorage(db),
      guilds: createDiscordGuildStorage(db),
      canUse: async () => f.state.canUse,
      readAppConfig: async () => ({
        endpoints: {
          agents: {
            channels: channelConfigSchema.parse({
              enabled: true,
              discord: { enabled: true, ...f.state.settings },
            }),
          },
        },
      }),
      browserSessions,
      sessionSecret: secret,
      publicBaseUrl,
      clientBaseUrl,
      logger: { error: logError },
    });
    const management = createDiscordManagementRuntime({
      bindings: createDiscordBindingStorage(db),
      directory: createDiscordDirectoryStorage(db),
      applications: f.deps.applications,
      guilds: createDiscordGuildStorage(db),
      states: createDiscordInstallStorage(db),
      keys: f.deps.keys,
      browserSessions,
      access: createMethods(db),
      readSettings: f.deps.readSettings,
      sessionSecret: secret,
      link: link.callback,
      publicBaseUrl,
      clientBaseUrl,
      findUser: (filter) => models.User.findOne(filter).lean(),
      isPrincipalActive: async () => true,
      hasCapability: async () => true,
      fetch: f.fetch,
      logger: { error: logError },
    });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const pairs = (req.get('cookie') ?? '').split(';').map((pair) => pair.trim().split('='));
      req.cookies = Object.fromEntries(pairs.filter(([name]) => name));
      next();
    });
    app.get(
      `${base}/oauth/callback`,
      preAuthTenantMiddleware,
      (req, _res, next) => {
        if (callbackUser) req.user = { id: callbackUser, tenantId };
        next();
      },
      management.callback,
    );
    app.post(
      '/links/accept',
      (req, _res, next) => {
        req.user = { id: req.get('x-test-user') ?? '', tenantId };
        tenantStorage.run({ tenantId }, () => next());
      },
      setOAuthSession,
      async (req, res) => {
        res.json(
          await link.accept(
            req,
            res,
            { userId: f.userId, name: 'Owner' },
            req.body.ticket,
            req.body.revision,
          ),
        );
      },
    );
  });
  afterEach(() => {
    const leaked = seen.join('\n');
    for (const value of [accessToken, 'private-one-time-code', refreshToken, secret])
      if (leaked.includes(value)) throw new Error('A response exposed a private value');
  });

  it('asks a browser without a bindable session to sign in again and leaves the ticket pending', async () => {
    const flow = await accept('');
    expect(flow.response.body).toEqual({ ok: false, error: { code: 'reauthenticate' } });
    expect(flow.sent.filter((item) => !item.startsWith('oauth_session='))).toEqual([]);
    expect(await consent()).toBe('pending');
    const wrong = await accept('refreshToken=another-browser');
    expect(wrong.response.body).toEqual({ ok: false, error: { code: 'reauthenticate' } });
    expect(await consent()).toBe('pending');
  });

  it('binds the proof to this browser with scoped httpOnly cookies and a Discord authorize URL', async () => {
    const flow = await accept();
    expect(flow.response.body).toMatchObject({
      ok: true,
      value: {
        provider: 'discord',
        state: 'accepted',
        authMode: 'oauth',
        nextStep: 'oauth_redirect',
        workspaceName: 'Private Guild',
        channelName: 'support',
      },
    });
    const url = new URL(flow.response.body.value.redirectUrl);
    expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://api.example/base/api/channels/discord/oauth/callback',
    );
    const set: string[] = [flow.headers].flat();
    expect(set.find((item) => item.startsWith(DISCORD_LINK_COOKIE + flow.flowId + '='))).toMatch(
      /Path=\/base\/api\/channels\/discord;.*HttpOnly; Secure; SameSite=Lax/,
    );
    expect(set.find((item) => item.startsWith('oauth_csrf' + flow.flowId + '='))).toMatch(
      /Path=\/base\/api\/channels\/discord\/oauth\/callback;.*HttpOnly; Secure; SameSite=Lax/,
    );
    expect(flow.claims).toMatchObject({ userId: f.userId, tenantId, flowId: flow.flowId });
    if (!flow.claims || typeof flow.claims === 'string') throw new Error('missing claims');
    const body = JSON.stringify(flow.response.body);
    for (const value of [flow.claims.nonce, flow.claims.verifier, flow.claims.sessionId])
      expect(body).not.toContain(value);
  });

  it('activates the consent and lands on the linked result', async () => {
    const flow = await accept();
    const response = await callback(flow.state, flow.sent);
    expect(response.headers.location).toBe(result + 'result=linked');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await consent()).toBe('active');
    if (!flow.claims || typeof flow.claims === 'string') throw new Error('missing claims');
    const leaked = seen.join('\n');
    expect(leaked).not.toContain(flow.claims.nonce);
    expect(leaked).not.toContain(flow.claims.verifier);
  });

  it('red team: another Discord account lands on identity_mismatch and revokes the ticket', async () => {
    const flow = await accept();
    f.state.discordUser = ids.otherId;
    const response = await callback(flow.state, flow.sent);
    expect(response.headers.location).toBe(result + 'error=identity_mismatch');
    expect(await consent()).toBe('revoked');
  });

  it('red team: a replayed callback is refused', async () => {
    const flow = await accept();
    await callback(flow.state, flow.sent);
    f.fetch.mockClear();
    const replay = await callback(flow.state, flow.sent);
    expect(replay.headers.location).toBe(result + 'error=invalid_state');
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('lands a link callback without its cookie on the link result, and other states on install', async () => {
    const flow = await accept();
    expect(flow.state).toMatch(/^L/);
    const sent = flow.sent.filter((item) => !item.startsWith(DISCORD_LINK_COOKIE));
    const response = await callback(flow.state, sent);
    expect(response.headers.location).toBe(result + 'error=invalid_state');
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await consent()).toBe('accepted');
    const install = await callback('I' + flow.state.slice(1), sent);
    expect(install.headers.location).toBe(
      'https://chat.example/channels/discord/result?error=discord_invalid_state',
    );
  });

  it.each(['another_flow', 'csrf', 'tenant', 'user', 'session_marker'])(
    'red team: a callback with the wrong %s is refused without activation',
    async (kind) => {
      const other = await accept();
      const flow = await accept(undefined, true);
      let sent = flow.sent;
      const name = DISCORD_LINK_COOKIE + flow.flowId + '=';
      if (kind === 'another_flow') {
        const foreign = other.sent.find((item) => item.startsWith(DISCORD_LINK_COOKIE))!;
        sent = [
          ...other.sent.filter((item) => !item.startsWith(DISCORD_LINK_COOKIE)),
          name + foreign.split('=')[1],
        ];
      }
      if (kind === 'csrf')
        sent = sent.map((item) =>
          item.startsWith('oauth_csrf') ? item.split('=')[0] + '=' + 'x'.repeat(64) : item,
        );
      if (kind === 'session_marker')
        sent = sent.filter((item) => !item.startsWith('oauth_session='));
      if (kind === 'user') callbackUser = String(new db.Types.ObjectId());
      const pending = request(app)
        .get(`${base}/oauth/callback`)
        .query({ state: flow.state, code: 'private-one-time-code', iss: 'https://discord.com' })
        .set('Cookie', sent);
      if (kind === 'tenant') pending.set('x-tenant-id', 'foreign');
      const response = record(await pending.expect(302));
      expect(response.headers.location).toBe(result + 'error=invalid_state');
      expect(f.fetch).not.toHaveBeenCalled();
      expect(await consent()).toBe('accepted');
    },
  );

  it('consumes the proof when Discord reports access_denied', async () => {
    const flow = await accept();
    const denied = await request(app)
      .get(`${base}/oauth/callback`)
      .query({ state: flow.state, error: 'access_denied' })
      .set('Cookie', flow.sent)
      .then(record);
    expect(denied.headers.location).toBe(result + 'error=denied');
    expect((await callback(flow.state, flow.sent)).headers.location).toBe(
      result + 'error=invalid_state',
    );
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('lets the accepting user prove again after Discord was cancelled', async () => {
    const flow = await accept();
    const denied = await request(app)
      .get(`${base}/oauth/callback`)
      .query({ state: flow.state, error: 'access_denied' })
      .set('Cookie', flow.sent)
      .then(record);
    expect(denied.headers.location).toBe(result + 'error=denied');
    expect(await consent()).toBe('accepted');
    const row = await f.row();
    if (!row) throw new Error('missing consent');
    const again = record(
      await request(app)
        .post('/links/accept')
        .set('x-test-user', f.userId)
        .set('Cookie', `refreshToken=${refreshToken}`)
        .send({ ticket: String(count).padStart(43, 't'), revision: row.revision })
        .expect(200),
    );
    expect(again.body).toMatchObject({ ok: true, value: { nextStep: 'oauth_redirect' } });
    const state = new URL(again.body.value.redirectUrl).searchParams.get('state') ?? '';
    const linked = await callback(state, cookies(again));
    expect(linked.headers.location).toBe(result + 'result=linked');
    expect(await consent()).toBe('active');
  });

  it('maps an unexpected failure to unavailable without raw diagnostics', async () => {
    const flow = await accept();
    f.fetch.mockRejectedValueOnce(new Error('private provider diagnostic'));
    const response = await callback(flow.state, flow.sent);
    expect(response.headers.location).toBe(result + 'error=unavailable');
    expect(JSON.stringify(logError.mock.calls)).not.toContain('private');
    expect(await consent()).toBe('accepted');
  });

  describe('in modal_pin mode', () => {
    const post = (ticket: string, revision: string) =>
      request(app)
        .post('/links/accept')
        .set('x-test-user', f.userId)
        .send({ ticket, revision })
        .expect(200)
        .then(record);
    beforeEach(() => {
      f.state.settings = {
        linking: { mode: 'modal_pin', proofLifetimeMs: 300000, pinAttempts: 5 },
      };
    });

    it('accepts without a browser session or OAuth cookies and answers with the code', async () => {
      const ticket = 'm'.repeat(43);
      const row = await f.issue(ticket);
      const response = await post(ticket, row.revision);
      expect(response.body).toEqual({
        ok: true,
        value: expect.objectContaining({
          provider: 'discord',
          state: 'accepted',
          authMode: 'modal_pin',
          nextStep: 'modal_pin',
          pin: expect.stringMatching(/^[A-HJ-NP-Z2-9]{6}$/),
        }),
      });
      expect(response.body.value).not.toHaveProperty('redirectUrl');
      const names = cookies(response).map((item) => item.split('=')[0]);
      expect(names.filter((name) => name !== 'oauth_session')).toEqual([]);
      expect(f.fetch).not.toHaveBeenCalled();
      expect(await consent()).toBe('accepted');
      expect(await f.row()).not.toHaveProperty('pin');
      expect(JSON.stringify(await f.row())).not.toContain(response.body.value.pin);
    });

    it('shows the code only to the accepting user, only after acceptance, and the same on replay', async () => {
      const ticket = 'n'.repeat(43);
      const row = await f.issue(ticket);
      const owner = { userId: f.userId, name: 'Owner' };
      const pending = await f.scoped(() => f.browser.preview(owner, ticket));
      expect(pending).toMatchObject({ ok: true, value: { state: 'pending' } });
      if (!pending.ok) throw new Error('expected a preview');
      expect(pending.value).not.toHaveProperty('pin');
      expect(pending.value).not.toHaveProperty('nextStep');
      const first = await post(ticket, row.revision);
      const pin = first.body.value.pin;
      const replay = await post(ticket, row.revision);
      expect(replay.body.value).toMatchObject({ state: 'accepted', pin });
      expect(await f.scoped(() => f.browser.preview(owner, ticket))).toMatchObject({
        ok: true,
        value: { state: 'accepted', nextStep: 'modal_pin', pin },
      });
      const other = { userId: String(new db.Types.ObjectId()), name: 'Other' };
      expect(await f.scoped(() => f.browser.preview(other, ticket))).toEqual({
        ok: false,
        error: { code: 'invalid_ticket' },
      });
      f.state.settings = {};
      const oauth = await f.scoped(() => f.browser.preview(owner, ticket));
      if (!oauth.ok) throw new Error('expected a preview');
      expect(oauth.value).not.toHaveProperty('pin');
    });

    it('tells the returning browser that the link was completed in Discord', async () => {
      const ticket = 'q'.repeat(43);
      const row = await f.issue(ticket);
      await post(ticket, row.revision);
      await db.models.DiscordConsent.updateOne(
        { userId: f.userId, state: 'accepted' },
        { $set: { state: 'active' } },
      );
      const done = await f.scoped(() =>
        f.browser.preview({ userId: f.userId, name: 'Owner' }, ticket),
      );
      expect(done).toMatchObject({ ok: true, value: { state: 'active' } });
      if (!done.ok) throw new Error('expected a preview');
      expect(done.value).not.toHaveProperty('pin');
      const other = { userId: String(new db.Types.ObjectId()), name: 'Other' };
      expect(await f.scoped(() => f.browser.preview(other, ticket))).toEqual({
        ok: false,
        error: { code: 'invalid_ticket' },
      });
    });
  });
});
