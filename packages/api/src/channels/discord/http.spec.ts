import '~/mcp/registry/__tests__/helpers/setupCredsEnv';
import { Keyv } from 'keyv';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';
import { ResourceType, PrincipalType, PermissionBits } from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  createDiscordDirectoryStorage,
  createDiscordBindingStorage,
  createDiscordConsentStorage,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  createDiscordInstallStorage,
  createDiscordBrowserSessionStorage,
  hashToken,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import type { DiscordHttpConfig } from './runtime';
import { DISCORD_MANAGEMENT_PATH, DISCORD_FLOW_COOKIE } from './http';
import { preAuthTenantMiddleware } from '~/middleware/preAuthTenant';
import { createSameOriginGuard } from '~/middleware/origin';
import { createDiscordManagementRuntime } from './runtime';
import { createDiscordDeploymentKeys } from './keys';
import { desired, fingerprint } from './manifest';
import { setOAuthSession } from '~/oauth/csrf';

describe.each(['standalone', 'replica set'])('Discord install HTTP on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const userId = '000000000000000000000001';
  const tenantId = 'discord-http';
  const applicationId = '123456789012345678';
  const guildId = '123456789012345680';
  const secret = 'private-jwt-secret-for-discord-http-tests';
  const publicBaseUrl = 'https://api.example/base';
  const clientBaseUrl = 'https://chat.example';
  const refreshToken = 'private-refresh-token';
  const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
  const base = DISCORD_MANAGEMENT_PATH;
  let mongo: MongoMemoryReplSet | MongoMemoryServer;
  let app: express.Express;
  let models: ReturnType<typeof createModels>;
  let settings: DiscordHttpConfig | undefined;
  let payloads: Record<string, unknown>;
  let providerFetch: jest.Mock<Promise<Response>, [string, RequestInit]>;
  const logError = jest.fn();
  let sessionId: string;

  let authenticate = true;
  let callbackUser: string | undefined;
  let openid:
    | {
        appUserId: string;
        tenantId: string;
        openidSubject: string;
        openidIssuer: string;
        expiresAt: number;
      }
    | undefined;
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
      .map((value) => value.split(';')[0]);
  };
  const authorize = (path: string) =>
    request(app)
      .post(path)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .set('Cookie', `refreshToken=${refreshToken}`);
  async function register() {
    return request(app)
      .put(`${base}/apps`)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .send({ applicationId, botToken: 'private-bot-token', clientSecret: 'private-client-secret' })
      .expect(200);
  }
  async function connect() {
    await register();
    const response = await authorize(`${base}/connect`).send({ applicationId }).expect(200);
    return {
      response,
      cookies: cookies(response),
      state: new URL(response.body.url).searchParams.get('state')!,
      flowId: response.body.flowId,
    };
  }
  const callback = (state: string, currentCookies: string[]) =>
    request(app)
      .get(`${base}/oauth/callback`)
      .query({ state, code: 'one-time-code', iss: 'https://discord.com', guild_id: '999' })
      .set('Cookie', currentCookies);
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
    await runAsSystem(async () => {
      for (const name of [
        'User',
        'Session',
        'DiscordApplication',
        'DiscordGuild',
        'DiscordInstall',
        'ResponseScope',
      ])
        await db.models[name]?.deleteMany({});
    });
    await scoped(async () => {
      await models.User.create({
        _id: userId,
        tenantId,
        provider: 'local',
        email: 'admin@example.test',
        role: 'ADMIN',
      });
      const session = await models.Session.create({
        user: userId,
        tenantId,
        refreshTokenHash: await hashToken(refreshToken),
        expiration: new Date(Date.now() + 3600000),
      });
      sessionId = String(session._id);
    });
    settings = {
      enabled: true,
      managementPageSize: 50,
      personalLookupConcurrency: 2,
      flowLifetimeMs: 60000,
      applicationClaimTtlMs: 60000,
      commandRecreationTtlMs: 60000,
      requestTimeoutMs: 1000,
      maxResponseBytes: 8192,
      botPermissions: '274877975552',
      management: {
        readsPerMinute: 15,
        writesPerMinute: 30,
        metadataCacheMs: 0,
        refusalMemoryMs: 10_000,
        refusalMemorySize: 4096,
        iconRefreshMs: 0,
        iconConcurrency: 2,
      },
      linking: { mode: 'oauth', proofLifetimeMs: 300000, pinAttempts: 5 },
    };
    logError.mockClear();
    authenticate = true;
    callbackUser = undefined;
    openid = undefined;
    payloads = {
      '/applications/@me': {
        id: applicationId,
        name: 'Bot',
        verify_key: 'a'.repeat(64),
        bot_require_code_grant: true,
      },
      '/users/@me': { id: applicationId, bot: true },
      '/oauth2/token': {
        token_type: 'Bearer',
        access_token: 'private-access-token',
        refresh_token: 'private-discord-refresh-token',
        scope: 'bot applications.commands guilds',
        guild: { id: guildId, name: 'Guild' },
      },
      '/oauth2/@me': {
        application: { id: applicationId },
        scopes: ['bot', 'applications.commands', 'guilds'],
      },
      '/users/@me/guilds?limit=200': [{ id: guildId, owner: true, permissions: '0' }],
      [`/guilds/${guildId}`]: { id: guildId, name: 'Verified guild' },
    };
    providerFetch = jest.fn<Promise<Response>, [string, RequestInit]>(async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname.replace('/api/v10', '') + parsed.search;
      if (!(path in payloads)) throw new Error('private provider diagnostic');
      return new Response(JSON.stringify(payloads[path]));
    });

    const methods = createMethods(db);
    const handlers = createDiscordManagementRuntime({
      bindings: createDiscordBindingStorage(db),
      directory: createDiscordDirectoryStorage(db),
      applications: createDiscordApplicationStorage(db),
      guilds: createDiscordGuildStorage(db),
      states: createDiscordInstallStorage(db),
      keys: createDiscordDeploymentKeys(process.env),
      browserSessions: createDiscordBrowserSessionStorage(db),
      access: methods,
      readSettings: async () => settings,
      sessionSecret: secret,
      publicBaseUrl,
      clientBaseUrl,
      findUser: (filter) => models.User.findOne(filter).lean(),
      isPrincipalActive: async (id) =>
        Boolean(
          await models.User.exists({ _id: id, agentTriggerDeletionStartedAt: { $exists: false } }),
        ),
      hasCapability: async (user) => user.role === 'ADMIN',
      fetch: providerFetch,
      cache: new Keyv(),
      logger: { error: logError },
    });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const pairs = (req.get('cookie') ?? '').split(';').map((pair) => pair.trim().split('='));
      req.cookies = Object.fromEntries(pairs.filter(([name]) => name));
      if (openid)
        Object.assign(req, { sessionID: 'browser-session', session: { openidTokens: openid } });
      next();
    });
    app.get(
      `${base}/oauth/callback`,
      preAuthTenantMiddleware,
      (req, _res, next) => {
        if (callbackUser) req.user = { id: callbackUser, tenantId };
        next();
      },
      handlers.callback,
    );
    app.use(base, (req, res, next) => {
      if (!authenticate || req.get('authorization') !== 'Bearer admin') {
        res.sendStatus(401);
        return;
      }
      req.user = { id: userId, tenantId };
      tenantStorage.run({ tenantId }, () => next());
    });
    const origin = createSameOriginGuard({ trustedOrigins: [publicBaseUrl, clientBaseUrl] });
    app.get(`${base}/agents/:agentId/bindings`, handlers.agentBindings);
    app.get(`${base}/agents/:agentId/binding`, handlers.binding);
    app.put(`${base}/agents/:agentId/binding`, origin, handlers.bind);
    app.delete(`${base}/agents/:agentId/binding`, origin, handlers.unbind);
    app.get(`${base}/apps`, handlers.applications);
    app.get(`${base}/guilds`, handlers.guilds);
    app.delete(`${base}/guilds/:installationId`, origin, handlers.disconnect);
    app.get(`${base}/apps/:applicationId/commands`, handlers.commands);
    app.post(`${base}/apps/:applicationId/commands`, origin, handlers.commands);
    app.put(`${base}/apps`, origin, handlers.configure);
    app.delete(`${base}/apps/:applicationId`, origin, handlers.remove);
    app.post(`${base}/connect`, origin, setOAuthSession, handlers.connect);
    app.delete(`${base}/attempts/:flowId`, origin, handlers.cancel);
  });

  it('issues secure proxy-scoped per-flow cookies without exposing private browser JSON', async () => {
    const flow = await connect();
    const headers = flow.response.headers['set-cookie'];
    const set = Array.isArray(headers) ? headers : [headers];
    expect(set).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Path=/base/api/channels/discord;'),
        expect.stringContaining('Path=/base/api/channels/discord/oauth/callback;'),
      ]),
    );
    expect(
      set.filter((value: string) => value.startsWith(`${DISCORD_FLOW_COOKIE}${flow.flowId}=`))[0],
    ).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const token = flow.cookies
      .find((cookie) => cookie.startsWith(`${DISCORD_FLOW_COOKIE}${flow.flowId}=`))!
      .split('=')[1];
    const claims = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: 'librechat:discord:oauth',
      audience: 'discord-installation',
    });
    expect(claims).toMatchObject({ userId, tenantId, sessionId, flowId: flow.flowId });
    expect(JSON.stringify(flow.response.body)).not.toMatch(/private-|sessionId|nonce/);
  });

  it('says that Discord did not approve a cancelled authorization', async () => {
    const flow = await connect();
    const response = await request(app)
      .get(`${base}/oauth/callback`)
      .query({ state: flow.state, error: 'access_denied' })
      .set('Cookie', flow.cookies)
      .expect(302);
    const landing = new URL(response.headers.location);
    expect(landing.searchParams.get('error')).toBe('discord_access_denied');
    expect(landing.searchParams.get('flowId')).toBe(flow.flowId);
  });

  it('gives a callback that lost its flow no flow ID to settle a waiting dialog with', async () => {
    const flow = await connect();
    const answer = providerFetch.getMockImplementation()!;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const exchanging = new Promise<void>((resolve) => (reached = resolve));
    providerFetch.mockImplementationOnce(async (url, init) => {
      reached();
      await held;
      return answer(url, init);
    });
    const first = callback(flow.state, flow.cookies).then((response) => response);
    await exchanging;
    const second = await callback(flow.state, flow.cookies).expect(302);
    release();
    const lost = new URL(second.headers.location);
    expect(lost.searchParams.get('error')).toBe('discord_invalid_state');
    expect(lost.searchParams.has('flowId')).toBe(false);
    const won = new URL((await first).headers.location);
    expect(won.searchParams.get('result')).toBe('connected');
    expect(won.searchParams.get('flowId')).toBe(flow.flowId);
  });

  it('restores the signed tenant, ignores callback hints and consumes a callback once', async () => {
    const flow = await connect();
    providerFetch.mockClear();
    const response = await callback(flow.state, flow.cookies).expect(302);
    expect(response.headers.location).toContain(
      'https://chat.example/channels/discord/result?applicationId=' + applicationId,
    );
    expect(new URL(response.headers.location).searchParams.get('flowId')).toBe(flow.flowId);
    expect(response.headers['cache-control']).toBe('no-store');
    await scoped(async () => {
      const guild = await db.models.DiscordGuild.findOne({ guildId }).lean();
      expect(guild).toMatchObject({ tenantId, guildId, applicationId, state: 'active' });
      expect(await db.models.DiscordInstall.countDocuments()).toBe(0);
    });
    providerFetch.mockClear();
    expect((await callback(flow.state, flow.cookies).expect(302)).headers.location).toContain(
      'discord_invalid_state',
    );
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps Discord user tokens out of storage and logs (denied=%s)',
    async (denied) => {
      const flow = await connect();
      if (denied) payloads['/users/@me/guilds?limit=200'] = [];
      const response = await callback(flow.state, flow.cookies).expect(302);
      const documents = await Promise.all(
        Object.values(db.connection.collections).map((collection) => collection.find({}).toArray()),
      );
      expect(
        JSON.stringify([documents, logError.mock.calls, response.headers, response.text]),
      ).not.toMatch(
        /private-access-token|private-discord-refresh-token|access_token|refresh_token/,
      );
    },
  );

  it.each(['missing', 'tampered', 'expired', 'wrong_session', 'missing_csrf', 'missing_marker'])(
    'rejects %s browser callback proof before provider exchange',
    async (kind) => {
      const flow = await connect();
      providerFetch.mockClear();
      let sent = [...flow.cookies];
      const item = sent.find((cookie) =>
        cookie.startsWith(`${DISCORD_FLOW_COOKIE}${flow.flowId}=`),
      )!;
      if (kind === 'missing')
        sent = sent.filter((cookie) => !cookie.startsWith(`${DISCORD_FLOW_COOKIE}${flow.flowId}=`));
      if (kind === 'tampered')
        sent = sent.map((cookie) => (cookie === item ? `${cookie}x` : cookie));
      if (kind === 'missing_csrf')
        sent = sent.filter((cookie) => !cookie.startsWith('oauth_csrf' + flow.flowId + '='));
      if (kind === 'missing_marker')
        sent = sent.filter((cookie) => !cookie.startsWith('oauth_session='));
      if (kind === 'expired' || kind === 'wrong_session') {
        const decoded = jwt.decode(item.split('=')[1]);
        if (!decoded || typeof decoded === 'string') throw new Error('Missing claims');
        const token = jwt.sign(
          {
            userId,
            tenantId,
            sessionId,
            nonce: kind === 'wrong_session' ? 'x'.repeat(43) : decoded.nonce,
            flowId: flow.flowId,
          },
          secret,
          {
            algorithm: 'HS256',
            issuer: 'librechat:discord:oauth',
            audience: 'discord-installation',
            expiresIn: kind === 'expired' ? -1 : 60,
          },
        );
        sent = sent.map((cookie) =>
          cookie === item ? `${DISCORD_FLOW_COOKIE}${flow.flowId}=${token}` : cookie,
        );
      }
      const response = await callback(flow.state, sent).expect(302);
      expect(response.headers.location).toContain('discord_invalid_state');
      expect(providerFetch).not.toHaveBeenCalled();
    },
  );

  it.each(['logout', 'account_swap', 'expired_session', 'foreign_host'])(
    'rejects %s after the flow starts',
    async (kind) => {
      const flow = await connect();
      providerFetch.mockClear();
      if (kind === 'logout')
        await scoped(async () => {
          await models.Session.deleteOne({ _id: sessionId });
        });
      if (kind === 'account_swap') callbackUser = '000000000000000000000002';
      if (kind === 'expired_session')
        await scoped(async () => {
          await models.Session.updateOne(
            { _id: sessionId },
            { $set: { expiration: new Date(Date.now() - 1000) } },
          );
        });
      const pending = callback(flow.state, flow.cookies);
      if (kind === 'foreign_host') pending.set('x-tenant-id', 'foreign');
      expect((await pending.expect(302)).headers.location).toContain('discord_invalid_state');
      expect(providerFetch).not.toHaveBeenCalled();
    },
  );

  it('answers a saved application with its public fields only', async () => {
    const saved = await register();
    expect(saved.body).toMatchObject({ applicationId });
    expect(JSON.stringify(saved.body)).not.toMatch(
      /encrypted|credentialEpoch|createdBy|generation|private-bot-token/,
    );
  });

  it('removes an application only at the revision the manager saw', async () => {
    const saved = await register();
    const remove = (revision: string) =>
      request(app)
        .delete(`${base}/apps/${applicationId}`)
        .set('Authorization', 'Bearer admin')
        .set('Origin', clientBaseUrl)
        .send({ revision });
    await remove(randomUUID()).expect(409);
    await remove(saved.body.revision).expect(200, { applicationId });
    const list = await request(app).get(`${base}/apps`).set('Authorization', 'Bearer admin');
    expect(list.body.applications).toEqual([]);
  });

  it('requires JWT and same-origin writes plus a valid original refresh session', async () => {
    await request(app).put(`${base}/apps`).send({ applicationId }).expect(401);
    await request(app)
      .put(`${base}/apps`)
      .set('Authorization', 'Bearer admin')
      .set('Origin', 'https://attacker.example')
      .set('Sec-Fetch-Site', 'cross-site')
      .send({ applicationId })
      .expect(403);
    await register();
    await request(app)
      .post(`${base}/connect`)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .send({ applicationId })
      .expect(401);
    await request(app)
      .post(`${base}/connect`)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .set('Cookie', 'refreshToken=wrong')
      .send({ applicationId })
      .expect(401);
    expect(await scoped(async () => db.models.DiscordInstall.countDocuments())).toBe(0);
  });

  it.each(['live', 'cookie-only', 'wrong-user', 'wrong-tenant'])(
    'checks the %s OpenID session',
    async (kind) => {
      await register();
      if (kind !== 'cookie-only')
        openid = {
          appUserId: kind === 'wrong-user' ? '000000000000000000000002' : userId,
          tenantId: kind === 'wrong-tenant' ? 'other' : tenantId,
          openidSubject: 'subject',
          openidIssuer: 'https://id.example',
          expiresAt: Date.now() + 60000,
        };
      const res = await authorize(base + '/connect')
        .set('Cookie', 'token_provider=openid; refreshToken=idp')
        .send({ applicationId });
      if (kind === 'live') {
        expect(res.status).toBe(200);
        const state = new URL(res.body.url).searchParams.get('state')!;
        expect((await callback(state, cookies(res))).headers.location).toContain(
          'result=connected',
        );
      } else if (kind === 'cookie-only') {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('reauthenticate');
        expect(res.body.error.lifetimeMs).toBe(60000);
        expect(await scoped(() => db.models.DiscordInstall.countDocuments())).toBe(0);
      } else expect(res.status).toBe(403);
    },
  );

  it.each(['appUserId', 'tenantId', 'openidSubject', 'openidIssuer'])(
    'rejects a changed OpenID %s on callback',
    async (field) => {
      await register();
      openid = {
        appUserId: userId,
        tenantId,
        openidSubject: 'subject',
        openidIssuer: 'https://id.example',
        expiresAt: Date.now() + 60000,
      };
      const res = await authorize(base + '/connect')
        .set('Cookie', 'token_provider=openid')
        .send({ applicationId })
        .expect(200);
      openid = { ...openid, [field]: 'changed' };
      providerFetch.mockClear();
      const state = new URL(res.body.url).searchParams.get('state')!;
      expect((await callback(state, cookies(res))).headers.location).toContain(
        'discord_invalid_state',
      );
      expect(providerFetch).not.toHaveBeenCalled();
    },
  );

  it('keeps another tab’s OAuth proof when a callback has unrelated state', async () => {
    const first = await connect();
    const second = await authorize(base + '/connect')
      .send({ applicationId })
      .expect(200);
    const jar = [...first.cookies, ...cookies(second)];
    const invalid = await callback('a'.repeat(43), jar);
    expect(invalid.headers['set-cookie']).toBeUndefined();
    const complete = await callback(first.state, jar).expect(302);
    expect(complete.headers.location).toContain('result=connected');
    expect(cookies(complete).join()).not.toContain(second.body.flowId);
  });

  it.each([
    { id: 'different', tenantId },
    { id: userId, tenantId: 'other' },
  ])('drops a recovered install when its principal changes', async (returning) => {
    await register();
    const res = await authorize(base + '/connect')
      .set('Cookie', 'token_provider=openid')
      .send({ applicationId, returning })
      .expect(403);
    expect(res.body.error.code).toBe('identity_changed');
    expect(await scoped(() => db.models.DiscordInstall.countDocuments())).toBe(0);
  });

  it('starts fresh state only after the same OpenID principal has a live session', async () => {
    await register();
    const begin = (returning?: { id: string; tenantId: string }) =>
      authorize(base + '/connect')
        .set('Cookie', 'token_provider=openid')
        .send({ applicationId, returning });
    await begin().expect(409);
    expect(await scoped(() => db.models.DiscordInstall.countDocuments())).toBe(0);
    openid = {
      appUserId: userId,
      tenantId,
      openidSubject: 'subject',
      openidIssuer: 'https://id.example',
      expiresAt: Date.now() + 60000,
    };
    const started = await begin({ id: userId, tenantId }).expect(200);
    expect(await scoped(() => db.models.DiscordInstall.countDocuments())).toBe(1);
    const state = new URL(started.body.url).searchParams.get('state')!;
    expect((await callback(state, cookies(started))).headers.location).toContain(
      'result=connected',
    );
    expect(await scoped(() => db.models.DiscordInstall.countDocuments())).toBe(0);
  });

  it('lists only published metadata and allows authorized cleanup while disabled', async () => {
    const flow = await connect();
    await callback(flow.state, flow.cookies).expect(302);
    settings = settings && { ...settings, enabled: false };
    const get = (path: string) =>
      request(app)
        .get(base + path)
        .set('Authorization', 'Bearer admin');
    const apps = await get('/apps').expect(200);
    expect(apps.body).toMatchObject({
      applications: [{ applicationId }],
      setup: { oauthCallbackUrl: publicBaseUrl + base + '/oauth/callback' },
    });
    expect(JSON.stringify(apps.body)).not.toMatch(
      /encrypted|credentialEpoch|createdBy|generation|private-bot-token/,
    );
    const listed = await get('/guilds').expect(200);
    expect(listed.body.guilds).toHaveLength(1);
    const guild = listed.body.guilds[0];
    const remove = (revision: string) =>
      request(app)
        .delete(base + '/guilds/' + guild.installationId)
        .set('Authorization', 'Bearer admin')
        .set('Origin', clientBaseUrl)
        .send({ revision });
    providerFetch.mockClear();
    await remove(guild.revision).expect(200);
    await remove(guild.revision).expect(409);
    expect((await get('/guilds')).body.guilds[0].state).toBe('disconnected');
    await get('/guilds?cursor=abc').expect(400);
    await get('/apps?cursor=abc').expect(400);
    await request(app)
      .get(base + '/guilds')
      .expect(401);
    await scoped(() => models.User.updateOne({ _id: userId }, { $set: { role: 'USER' } }));
    await get('/guilds').expect(403);
    await get('/apps').expect(403);
    await remove(guild.revision).expect(403);
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it('adopts exact commands, reports portal replacements and recovers a lost recreation acknowledgement once', async () => {
    const revision = (await register()).body.revision;
    const path = base + '/apps/' + applicationId + '/commands';
    const write = () => authorize(path).send({ revision });
    const read = () =>
      request(app).get(path).set('Authorization', 'Bearer admin').query({ revision });
    const item = (name: Parameters<typeof desired>[0], id: string) => ({
      ...desired(name),
      id,
      application_id: applicationId,
    });
    let remote = [item('link', '201'), item('status', '202'), item('ask', '204')];
    let lose = false;
    let nextId = 300;
    const writes: string[] = [];
    providerFetch.mockImplementation(async (url, init) => {
      if (!url.includes('/commands')) throw new Error('unexpected route');
      if (!init.method || init.method === 'GET') return Response.json(remote);
      const data = JSON.parse(String(init.body));
      const command = item(data.name, String(nextId++));
      remote.push(command);
      writes.push(String(init.method));
      if (lose) throw new Error('lost acknowledgement');
      return Response.json(command);
    });
    expect((await write().expect(200)).body).toMatchObject({ state: 'registered' });
    expect(writes).toEqual([]);
    const storedGeneration = async () =>
      (
        await scoped(() =>
          createDiscordApplicationStorage(db).registration(applicationId, revision),
        )
      )?.generation;
    const generation = await storedGeneration();
    expect(generation).toBeDefined();
    if (!generation) throw new Error('registration generation missing');
    const storage = createDiscordConsentStorage(db);
    const fence = { eventId: '51', leaseUntil: new Date(Date.now() + 60000) };
    const prepareButton = async (actorId: string, hash: string) => {
      const target = {
        applicationId,
        installationId: randomUUID(),
        installationOwner: userId,
        applicationOwner: userId,
        guildId,
        channelId: '30',
        actorId,
        bindingRevision: randomUUID(),
        registrationGeneration: generation,
      };
      const ticket = {
        linkId: randomUUID(),
        ticketHash: hash.repeat(64),
        expiresAt: fence.leaseUntil,
      };
      const pending = await scoped(() => storage.issue(target, fence, ticket));
      if (!pending) throw new Error('pending consent missing');
      const referenceHash = 'f'.repeat(64);
      const accepted = await scoped(() =>
        storage.accept(
          {
            ...ticket,
            revision: pending.revision,
            userId,
            label: 'Display',
            confirmationHash: referenceHash,
          },
          async () => true,
        ),
      );
      if (!accepted) throw new Error('accepted consent missing');
      return () =>
        scoped(() =>
          storage.confirm(
            target,
            { ...fence, eventId: '52' },
            { revision: accepted.revision, referenceHash, expiresAt: fence.leaseUntil },
          ),
        );
    };
    const kept = await prepareButton('40', 'a');
    const cancelled = await prepareButton('41', 'b');
    await write().expect(200);
    expect(await storedGeneration()).toBe(generation);
    // Simulate process loss after the application elected this confirmation, before
    // the consent row was activated. The next management read can finish it.
    const interrupted = jest
      .spyOn(db.models.DiscordConsent.collection, 'updateOne')
      .mockRejectedValueOnce(new Error('interrupted activation'));
    try {
      await expect(kept()).rejects.toThrow('interrupted activation');
    } finally {
      interrupted.mockRestore();
    }
    await read().expect(200);
    expect((await kept())?.state).toBe('active');
    remote = [item('status', '202'), item('ask', '204')];
    const sweep = jest
      .spyOn(db.models.DiscordConsent.collection, 'updateMany')
      .mockImplementationOnce(async () => {
        // The app transition is durable, but outstanding consent rows have not been swept.
        const result = await cancelled();
        if (result !== null) throw new Error('Old confirmation became active');
        throw new Error('Sweep interrupted');
      });
    try {
      await read().expect(503);
    } finally {
      sweep.mockRestore();
    }
    expect(await cancelled()).toBeNull();
    expect((await read().expect(200)).body).toMatchObject({ state: 'missing', command: 'link' });
    const invalidated = await storedGeneration();
    expect(invalidated).not.toBe(generation);
    expect(writes).toEqual([]);
    remote.push(item('link', '203'));
    expect((await write().expect(200)).body).toMatchObject({ state: 'conflict', command: 'link' });
    expect(writes).toEqual([]);
    remote.pop();
    lose = true;
    await write().expect(503);
    lose = false;
    expect((await write().expect(200)).body).toMatchObject({ state: 'registered' });
    expect(writes).toEqual(['POST']);
    const stored = await scoped(() =>
      createDiscordApplicationStorage(db).registration(applicationId, revision),
    );
    expect(stored?.generation).toBe(invalidated);
    expect(await cancelled()).toBeNull();
    expect(stored?.owned.link?.id).toBe('300');
    expect(stored?.intents.link).toBeUndefined();
  });

  it('preflights all names and patches an unchanged owned definition by ID on upgrade', async () => {
    const revision = (await register()).body.revision;
    const write = () => authorize(base + '/apps/' + applicationId + '/commands').send({ revision });
    const link = {
      ...desired('link'),
      id: '601',
      application_id: applicationId,
      description: 'Earlier manifest',
    };
    const status = { ...desired('status'), id: '602', application_id: applicationId };
    const ask = { ...desired('ask'), id: '603', application_id: applicationId };
    let entries = [link, { ...status, description: 'Unrelated command' }, ask];
    const changes: string[] = [];
    providerFetch.mockImplementation(async (url, init) => {
      if (!init.method || init.method === 'GET') return Response.json(entries);
      changes.push(String(init.method) + ' ' + new URL(url).pathname);
      entries = [{ ...link, ...desired('link') }, status, ask];
      return Response.json(entries[0]);
    });
    const denied = await write().expect(200);
    expect(denied.body).toMatchObject({
      state: 'conflict',
      action: 'remove_or_rename_or_use_dedicated_application',
    });
    expect(changes).toEqual([]);
    await scoped(async () => {
      const storage = createDiscordApplicationStorage(db);
      const current = await storage.registration(applicationId, revision);
      if (!current) throw new Error('registration missing');
      const saved = await storage.saveRegistration({
        applicationId,
        expectedToken: current.token,
        value: {
          ...current,
          token: 'previous-version',
          version: 0,
          owned: { link: { id: link.id, definition: fingerprint(link) } },
        },
      });
      expect(saved).toBe(true);
    });
    entries = [link, status, ask];
    expect((await write().expect(200)).body).toMatchObject({ state: 'registered' });
    expect(changes).toEqual(['PATCH /api/v10/applications/' + applicationId + '/commands/601']);
  });

  it('requires live agent SHARE, installation management and resolved VIEW_CHANNEL to bind', async () => {
    const flow = await connect();
    await callback(flow.state, flow.cookies).expect(302);
    const get = (path: string) =>
      request(app)
        .get(base + path)
        .set('Authorization', 'Bearer admin');
    const guild = (await get('/guilds').expect(200)).body.guilds[0];
    const application = (await get('/apps').expect(200)).body.applications[0];
    const agent = new mongoose.Types.ObjectId();
    const id = 'agent_' + agent;
    await models.Agent.collection.insertOne({ _id: agent, id, tenantId });
    const acl = {
      tenantId,
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(userId),
      resourceType: ResourceType.AGENT,
      resourceId: agent,
    };
    const channelId = '123456789012345681';
    const target = { installationId: guild.installationId, externalChannelId: channelId };
    const input = {
      ...target,
      installationRevision: guild.revision,
      applicationRevision: application.revision,
    };
    const path = '/agents/' + id + '/binding';
    const change = (body: typeof input & { expectedRevision?: string }, route = path) =>
      request(app)
        .put(base + route)
        .set('Authorization', 'Bearer admin')
        .set('Origin', clientBaseUrl)
        .send(body);
    providerFetch.mockClear();
    await change(input).expect(403);
    await get(path + 's').expect(403);
    expect(providerFetch).not.toHaveBeenCalled();
    await models.AclEntry.collection.insertOne({ ...acl, permBits: PermissionBits.SHARE });
    payloads[`/channels/${channelId}`] = {
      id: channelId,
      guild_id: guildId,
      type: 0,
      name: 'librechat',
    };
    payloads[`/guilds/${guildId}`] = {
      id: guildId,
      name: 'Verified guild',
      owner_id: '999',
      roles: [{ id: guildId, permissions: '0' }],
    };
    payloads[`/guilds/${guildId}/members/${applicationId}`] = { roles: [] };
    const inspect = () =>
      get(path)
        .query({ ...target, inspect: 'true' })
        .expect(200);
    expect((await inspect()).body.inspection).toEqual({
      applicationRevision: application.revision,
      installationRevision: guild.revision,
      canAssign: false,
    });
    expect((await change(input).expect(409)).body.error.code).toBe('missing_permissions');
    const defaultFetch = providerFetch.getMockImplementation()!;
    providerFetch.mockImplementation(async (url, init) =>
      url.includes(`/channels/${channelId}`)
        ? new Response('', { status: 429, headers: { 'retry-after': '0.001' } })
        : defaultFetch(url, init),
    );
    expect(
      (
        await get(path)
          .query({ ...target, inspect: 'true' })
          .expect(429)
      ).body.error.code,
    ).toBe('rate_limited');
    providerFetch.mockImplementation(async (url, init) =>
      url.includes(`/channels/${channelId}`)
        ? new Response('', { status: 503 })
        : defaultFetch(url, init),
    );
    expect(
      (
        await get(path)
          .query({ ...target, inspect: 'true' })
          .expect(503)
      ).body.error.code,
    ).toBe('provider_unavailable');
    providerFetch.mockImplementation((url, init) =>
      url.includes(`/channels/${channelId}`)
        ? new Promise<Response>(() => {})
        : defaultFetch(url, init),
    );
    expect(
      (
        await get(path)
          .query({ ...target, inspect: 'true' })
          .expect(503)
      ).body.error.code,
    ).toBe('timeout');
    providerFetch.mockImplementation(defaultFetch);
    payloads[`/guilds/${guildId}`] = {
      id: guildId,
      name: 'Verified guild',
      owner_id: '999',
      roles: [{ id: guildId, permissions: '1024' }],
    };
    expect((await inspect()).body.inspection.canAssign).toBe(true);
    const fallbackReads = jest.spyOn(models.User, 'findById');
    const bound = await change(input).expect(200);
    const fallbackCount = fallbackReads.mock.calls.length;
    fallbackReads.mockRestore();
    expect(fallbackCount).toBe(0);
    providerFetch.mockClear();
    expect((await get(path + 's').expect(200)).body.bindings).toEqual([
      expect.objectContaining({
        installationId: guild.installationId,
        externalChannelId: channelId,
        serverName: 'Verified guild',
        channelName: 'librechat',
        revision: bound.body.revision,
      }),
    ]);
    await get(path + 's')
      .query({ cursor: 'invalid' })
      .expect(400);
    expect(providerFetch).not.toHaveBeenCalled();
    expect((await inspect()).body).toMatchObject({
      assignedToThisAgent: true,
      revision: bound.body.revision,
      inspection: {
        applicationRevision: application.revision,
        installationRevision: guild.revision,
        canAssign: false,
      },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect((await get(path).query(target).expect(200)).body).toMatchObject({
      assignedToThisAgent: true,
      revision: bound.body.revision,
    });
    await change(input).expect(409);
    await models.AclEntry.collection.updateOne(acl, { $set: { permBits: PermissionBits.VIEW } });
    await get(path).query(target).expect(403);
    await models.AclEntry.collection.updateOne(acl, { $set: { permBits: PermissionBits.SHARE } });
    const other = new mongoose.Types.ObjectId();
    const otherId = 'agent_' + other;
    const otherPath = '/agents/' + otherId + '/binding';
    await models.Agent.collection.insertOne({ _id: other, id: otherId, tenantId });
    await models.AclEntry.collection.insertOne({
      ...acl,
      resourceId: other,
      permBits: PermissionBits.SHARE,
    });
    await models.AclEntry.collection.updateOne(acl, { $set: { permBits: PermissionBits.VIEW } });
    const inspected = await get(otherPath).query(target).expect(200);
    expect(inspected.body).toEqual({
      revision: bound.body.revision,
      occupied: true,
      assignedToThisAgent: false,
    });
    const replacement = { ...input, expectedRevision: bound.body.revision };
    expect((await change(replacement, otherPath).expect(403)).body.error.code).toBe(
      'outgoing_share_required',
    );
    await models.AclEntry.collection.updateOne(acl, { $set: { permBits: PermissionBits.SHARE } });
    payloads[`/channels/${channelId}`] = {
      id: channelId,
      guild_id: guildId,
      type: 0,
      name: 'support',
    };
    const contenders = await Promise.all([
      change(replacement, otherPath),
      change(replacement, otherPath),
    ]);
    expect(contenders.map((res) => res.status).sort()).toEqual([200, 409]);
    const replaced = contenders.find((res) => res.status === 200)!;
    providerFetch.mockClear();
    expect((await get(otherPath + 's').expect(200)).body.bindings).toEqual([
      expect.objectContaining({
        externalChannelId: channelId,
        serverName: 'Verified guild',
        channelName: 'support',
        revision: replaced.body.revision,
      }),
    ]);
    expect(providerFetch).not.toHaveBeenCalled();
    await change(replacement, otherPath).expect(409);
    await models.Agent.collection.deleteOne({ _id: other });
    expect((await get(path).query(target).expect(200)).body.occupied).toBe(false);
    const recovered = await change(input).expect(200);
    await change({ ...input, expectedRevision: replaced.body.revision }).expect(409);
    const remove = (revision: string) =>
      request(app)
        .delete(base + path)
        .set('Authorization', 'Bearer admin')
        .set('Origin', clientBaseUrl)
        .send({ ...input, expectedRevision: revision });
    await remove(replaced.body.revision).expect(409);
    await remove(recovered.body.revision).expect(200);
    expect((await get(path).query(target).expect(200)).body.occupied).toBe(false);
    // Managers can still remove an existing binding after its guild installation is disconnected.
    const beforeDisconnect = await change(input).expect(200);
    const disconnected = await request(app)
      .delete(`${base}/guilds/${guild.installationId}`)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .send({ revision: guild.revision })
      .expect(200);
    await request(app)
      .delete(base + path)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .send({
        ...input,
        installationRevision: disconnected.body.revision,
        expectedRevision: beforeDisconnect.body.revision,
      })
      .expect(200);
    await scoped(() => models.User.updateOne({ _id: userId }, { $set: { role: 'USER' } }));
    await change({ ...input, expectedRevision: bound.body.revision }).expect(403);
  });

  it('rechecks Discord for an assignment after a cached inspection allowed it', async () => {
    settings = {
      ...settings!,
      management: {
        readsPerMinute: 15,
        writesPerMinute: 30,
        metadataCacheMs: 45_000,
        refusalMemoryMs: 10_000,
        refusalMemorySize: 4096,
        iconRefreshMs: 0,
        iconConcurrency: 2,
      },
    };
    const flow = await connect();
    await callback(flow.state, flow.cookies).expect(302);
    const get = (path: string) =>
      request(app)
        .get(base + path)
        .set('Authorization', 'Bearer admin');
    const guild = (await get('/guilds').expect(200)).body.guilds[0];
    const application = (await get('/apps').expect(200)).body.applications[0];
    const agent = new mongoose.Types.ObjectId();
    const id = 'agent_' + agent;
    await models.Agent.collection.insertOne({ _id: agent, id, tenantId });
    await models.AclEntry.collection.insertOne({
      tenantId,
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(userId),
      resourceType: ResourceType.AGENT,
      resourceId: agent,
      permBits: PermissionBits.SHARE,
    });
    const channelId = '123456789012345682';
    const target = { installationId: guild.installationId, externalChannelId: channelId };
    const roles = (permissions: string) => ({
      id: guildId,
      name: 'Verified guild',
      owner_id: '999',
      roles: [{ id: guildId, permissions }],
    });
    payloads[`/channels/${channelId}`] = { id: channelId, guild_id: guildId, type: 0, name: 'x' };
    payloads[`/guilds/${guildId}`] = roles('1024');
    payloads[`/guilds/${guildId}/members/${applicationId}`] = { roles: [] };
    const path = '/agents/' + id + '/binding';
    const inspect = async () =>
      (
        await get(path)
          .query({ ...target, inspect: 'true' })
          .expect(200)
      ).body.inspection;
    const lookups = () =>
      providerFetch.mock.calls.filter(([url]) => url.endsWith(`/guilds/${guildId}`)).length;
    providerFetch.mockClear();
    expect((await inspect()).canAssign).toBe(true);
    expect(lookups()).toBe(1);
    payloads[`/guilds/${guildId}`] = roles('0');
    expect((await inspect()).canAssign).toBe(true);
    expect(lookups()).toBe(1);
    const refused = await request(app)
      .put(base + path)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .send({
        ...target,
        installationRevision: guild.revision,
        applicationRevision: application.revision,
      })
      .expect(409);
    expect(refused.body.error.code).toBe('missing_permissions');
    expect(lookups()).toBe(2);
    expect((await inspect()).canAssign).toBe(false);
  });

  it('cancels the active session flow', async () => {
    const flow = await connect();
    await request(app)
      .delete(`${base}/attempts/${flow.flowId}`)
      .set('Authorization', 'Bearer admin')
      .set('Origin', clientBaseUrl)
      .set('Cookie', flow.cookies)
      .expect(200);
    expect((await callback(flow.state, flow.cookies).expect(302)).headers.location).toContain(
      'discord_invalid_state',
    );
  });
});
