import '~/mcp/registry/__tests__/helpers/setupCredsEnv';
import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';
import session from 'express-session';
import { createHmac } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  FileSources,
  Permissions,
  PermissionTypes,
  PrincipalType,
  channelConfigSchema,
  slackWorkspaceBotScopes,
} from 'librechat-data-provider';
import {
  hashToken,
  createModels,
  createSlackWorkspaceStorage,
  createDiscordBrowserSessionStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import type { AppConfig, SlackWorkspaceStorage } from '@librechat/data-schemas';
import type { SlackWorkspaceApp, SlackWorkspaceService, SlackGatewayState } from './workspaces';
import type { ServerRequest } from '~/types/http';
import { capabilityContextMiddleware, generateCapabilityCheck } from '~/middleware/capabilities';
import { encryptCredential, decryptCredential } from '~/crypto/credentials';
import { createSlackWorkspaceRuntime } from './workspaceRuntime';
import { createSlackWorkspaceHandlers } from './workspaceHttp';
import { createSlackAnswerMarker } from './workspaceAdmin';
import { createSlackWorkspaceService } from './workspaces';
import { createPeoplePickerAccess } from '~/acl/search';
import { setOAuthSession } from '~/oauth/csrf';

describe('Slack workspace installation', () => {
  const db = new mongoose.Mongoose();
  let mongo: MongoMemoryReplSet;
  let storage: SlackWorkspaceStorage;
  let service: SlackWorkspaceService;
  let app: SlackWorkspaceApp | undefined;
  const principal = { id: '000000000000000000000001', tenantId: 'org-a' };
  const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const canManage = jest.fn(async () => true);
  const previousJwtSecret = process.env.JWT_SECRET;
  const scoped = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId: 'org-a' }, fn);
  const grant = {
    ok: true,
    app_id: 'A123',
    token_type: 'bot',
    access_token: 'xoxb-test-only-token',
    bot_user_id: 'U123',
    team: { id: 'T123', name: 'Test workspace' },
    scope: slackWorkspaceBotScopes(false).join(','),
  };
  const signedIn = async () => true;
  /** Server-side sessions of OpenID sign-ins, as one replica holds them. */
  let sessions: session.MemoryStore;
  /** What such a session holds, when a test signs in that way. */
  let openid: Record<string, string | number>;
  const refreshCookie = 'refreshToken=browser-refresh-token';
  const signIn = () =>
    runAsSystem(async () =>
      db.models.Session.create({
        user: principal.id,
        tenantId: 'org-a',
        refreshTokenHash: await hashToken('browser-refresh-token'),
        expiration: new Date(Date.now() + 600_000),
      }),
    );
  const signOut = () => runAsSystem(() => db.models.Session.deleteMany({}));
  /** The cookies a browser brings back from Slack after starting a connection. */
  const browserCookies = (response: supertest.Response): string[] =>
    [response.headers['set-cookie']].flat().map((value) => value.split(';')[0]);
  const reply = (body = grant) => new Response(JSON.stringify(body), { status: 200 });
  const start = async (workspaceId?: string) => {
    const result = await scoped(() => service.start(principal, workspaceId));
    if (!result.ok) throw new Error(result.error.code);
    const state = new URL(result.value.url).searchParams.get('state')!;
    const pending = await service.flow(state);
    if (!pending) throw new Error('Missing test flow');
    const flow = await scoped(() => service.claim(pending));
    if (!flow) throw new Error('Missing test claim');
    return { ...result.value, state, flow };
  };

  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    createModels(db);
    storage = createSlackWorkspaceStorage(db);
  }, 60000);
  afterAll(async () => {
    if (previousJwtSecret == null) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
    await db.disconnect();
    await mongo?.stop();
  });
  beforeEach(async () => {
    await runAsSystem(async () => {
      for (const name of [
        'SlackWorkspace',
        'SlackInstall',
        'SlackInstallGeneration',
        'SlackSetup',
        'AclEntry',
        'Session',
        'User',
        'ResponseScope',
      ])
        await db.models[name]?.deleteMany({});
    });
    app = {
      appId: 'A123',
      clientId: '123.456',
      clientSecret: 'test-client-secret',
      signingSecret: 'test-signing-secret',
      redirectUri: 'https://chat.example/base/api/channels/workspaces/oauth/callback',
      nativeSessions: false,
      flowLifetimeMs: 600_000,
      requestTimeoutMs: 10_000,
      maxResponseBytes: 65_536,
    };
    canManage.mockReset().mockResolvedValue(true);
    request.mockReset().mockImplementation(async () => reply());
    service = createSlackWorkspaceService({
      storage,
      config: async () => app,
      canManage,
      fetch: request,
      encrypt: encryptCredential,
      decrypt: decryptCredential,
      logError: jest.fn(),
    });
    process.env.JWT_SECRET = 'slack-workspace-test-secret';
    await signIn();
    sessions = new session.MemoryStore();
  });

  it('stores only the state hash, exchanges on the fixed Slack endpoint and encrypts the bot grant', async () => {
    const { state, flow, url } = await start();
    expect(new URL(url).origin).toBe('https://slack.com');
    expect(JSON.stringify(flow)).not.toContain(state);
    const result = await scoped(() => service.finish(flow, 'test-code', signedIn));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.teamId).toBe('T123');
    expect(JSON.stringify(result)).not.toContain(grant.access_token);
    const stored = await scoped(() => storage.read(result.value.workspaceId));
    expect(stored?.encryptedBotToken).toMatch(/^v3:/);
    expect(await decryptCredential(stored!.encryptedBotToken!)).toBe(grant.access_token);
    expect(request).toHaveBeenCalledWith(
      'https://slack.com/api/oauth.v2.access',
      expect.objectContaining({
        redirect: 'error',
        method: 'POST',
      }),
    );
    expect(await service.flow(state)).toBeNull();
  });

  it('registers encrypted organization app credentials without returning either secret', async () => {
    const result = await scoped(() =>
      service.configureApp(principal, {
        appId: 'A123',
        clientId: '123.456',
        clientSecret: 'test-client-secret',
        signingSecret: 'test-signing-secret',
      }),
    );
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('secret');
    const stored = await scoped(() => storage.app('A123'));
    expect(stored?.encryptedClientSecret).toMatch(/^v3:/);
    expect(stored?.encryptedSigningSecret).toMatch(/^v3:/);
    expect(await decryptCredential(stored!.encryptedClientSecret!)).toBe('test-client-secret');
    expect(await decryptCredential(stored!.encryptedSigningSecret!)).toBe('test-signing-secret');
    expect(await tenantStorage.run({ tenantId: 'org-b' }, () => storage.app('A123'))).toBeNull();
  });

  it('validates display names and permits metadata-only edits without replacing encrypted secrets', async () => {
    const input = {
      appId: 'A123',
      clientId: '123.456',
      clientSecret: 'test-client-secret',
      signingSecret: 'test-signing-secret',
      name: '  Support bot  ',
    };
    const created = await scoped(() => service.configureApp(principal, input));
    if (!created.ok) throw new Error('Test registration failed');
    expect(created.value.name).toBe('Support bot');
    const before = await scoped(() => storage.app('A123'));
    const renamed = await scoped(() =>
      service.configureApp(principal, {
        appId: 'A123',
        clientId: '123.456',
        name: 'Help desk',
        expectedRevision: created.value.revision,
      }),
    );
    expect(renamed).toMatchObject({ ok: true, value: { name: 'Help desk' } });
    const after = await scoped(() => storage.app('A123'));
    expect(after?.encryptedClientSecret).toBe(before?.encryptedClientSecret);
    expect(after?.encryptedSigningSecret).toBe(before?.encryptedSigningSecret);
    expect(JSON.stringify(renamed)).not.toContain('secret');
    expect(
      await scoped(() => service.configureApp(principal, { appId: 'A999', clientId: '123.456' })),
    ).toEqual({ ok: false, error: { code: 'invalid_install' } });
    expect(
      await scoped(() => service.configureApp(principal, { ...input, clientSecret: '' })),
    ).toEqual({ ok: false, error: { code: 'invalid_install' } });
  });

  describe('address checks kept during setup', () => {
    const at = new Date();
    const check = (secret: string, age = 0) => {
      const timestamp = String(Math.floor(at.getTime() / 1000) - age);
      const body = '{"type":"url_verification","challenge":"check"}';
      const digest = createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
      return {
        at,
        timestamp,
        signature: `v0=${digest}`,
        body: Buffer.from(body).toString('base64'),
      };
    };
    const save = async (appId: string, signingSecret: string, expectedRevision?: string) => {
      const input = { appId, clientId: '123.456', clientSecret: 'client', signingSecret };
      const result = await scoped(() =>
        service.configureApp(principal, { ...input, expectedRevision }),
      );
      if (!result.ok) throw new Error(result.error.code);
      return result.value;
    };
    const hold = (...checks: Array<ReturnType<typeof check>>) =>
      scoped(async () => {
        await storage.openSetup(at);
        for (const held of checks) await storage.holdAddressCheck(held);
      });
    const kept = () => scoped(() => storage.heldAddressChecks(new Date()));
    const listed = async (appId: string) =>
      (await scoped(() => storage.apps())).apps.find((one) => one.appId === appId);
    it('records one once the secret that signed it is saved', async () => {
      await hold(check('first-app'), check('second-app'));
      const mistaken = await save('A123', 'mistyped');
      expect(mistaken.eventsVerifiedAt).toBeUndefined();
      const corrected = await save('A123', 'first-app', mistaken.revision);
      expect(corrected.eventsVerifiedAt).toBe(at.toISOString());
      expect((await save('A456', 'second-app')).eventsVerifiedAt).toBe(at.toISOString());
      expect(await kept()).toEqual([]);
    });

    it('never records an app whose secret another app has', async () => {
      await save('A123', 'shared');
      await hold(check('shared'));
      expect((await save('A456', 'shared')).eventsVerifiedAt).toBeUndefined();
      expect(await listed('A123')).not.toHaveProperty('eventsVerifiedAt');
      expect(await kept()).toEqual([]);
    });

    it('lets only one of two claims have a check', async () => {
      await hold(check('first-app'));
      const claim = () => scoped(() => storage.claimAddressChecks([check('first-app').signature]));
      expect((await Promise.all([claim(), claim()])).sort()).toEqual([false, true]);
    });

    it('records nothing when the check cannot be claimed', async () => {
      await hold(check('first-app'));
      jest.spyOn(storage, 'claimAddressChecks').mockRejectedValueOnce(new Error('unavailable'));
      expect((await save('A123', 'first-app')).eventsVerifiedAt).toBeUndefined();
      expect(await listed('A123')).not.toHaveProperty('eventsVerifiedAt');
    });

    it('passes over a broken kept entry', async () => {
      await hold(check('first-app'), { ...check('first-app', 1), signature: 'v0=short' });
      expect((await save('A123', 'first-app')).eventsVerifiedAt).toBe(at.toISOString());
    });

    it('keeps the later time of a check that arrived while a kept one waited', async () => {
      await hold(check('first-app'));
      const later = new Date(at.getTime() + 60_000);
      const claim = storage.claimAddressChecks.bind(storage);
      jest.spyOn(storage, 'claimAddressChecks').mockImplementationOnce(async (signatures) => {
        const [{ encryptedSigningSecret }] = await storage.signingSecrets('A123');
        await storage.markEventsVerified('A123', encryptedSigningSecret, later);
        return claim(signatures);
      });
      await save('A123', 'first-app');
      expect((await listed('A123'))?.eventsVerifiedAt).toBe(later.toISOString());
    });
  });

  it('rejects users without organization management permission before creating an attempt', async () => {
    canManage.mockResolvedValue(false);
    expect(await scoped(() => service.start(principal))).toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a principal from another tenant even when it has administrator privileges', async () => {
    expect(await scoped(() => service.start({ ...principal, tenantId: 'org-b' }))).toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(canManage).not.toHaveBeenCalled();
  });

  it('rechecks admin permission after the provider exchange', async () => {
    const { flow } = await start();
    request.mockImplementationOnce(async () => {
      canManage.mockResolvedValue(false);
      return reply();
    });
    expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect((await scoped(() => storage.list())).workspaces).toEqual([]);
  });

  it('does not silently complete with a replaced app or a different workspace on reconnect', async () => {
    const { flow } = await start();
    app = { ...app!, clientId: 'different-client' };
    expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toEqual({
      ok: false,
      error: { code: 'invalid_install' },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('uses the workspace Slack actually installed, rather than a browser-supplied tenant or hint', async () => {
    const { flow } = await start();
    request.mockImplementationOnce(async () =>
      reply({ ...grant, team: { id: 'TOTHER', name: 'Chosen in Slack' } }),
    );
    const result = await scoped(() => service.finish(flow, 'test-code', signedIn));
    expect(result).toMatchObject({
      ok: true,
      value: { tenantId: 'org-a', teamId: 'TOTHER', teamName: 'Chosen in Slack' },
    });
  });

  it('allows multiple workspaces for the same app within one tenant while blocking another tenant', async () => {
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'first-code', signedIn));
    if (!installed.ok) throw new Error('Test setup failed');
    const second = await start();
    request.mockImplementationOnce(async () =>
      reply({ ...grant, team: { id: 'TSECOND', name: 'Second workspace' } }),
    );
    const installedSecond = await scoped(() =>
      service.finish(second.flow, 'second-code', signedIn),
    );
    expect(installedSecond).toMatchObject({
      ok: true,
      value: { tenantId: 'org-a', teamId: 'TSECOND', teamName: 'Second workspace' },
    });
    expect((await scoped(() => storage.list())).workspaces).toHaveLength(2);
    const otherPrincipal = { id: '000000000000000000000002', tenantId: 'org-b' };
    expect(
      await tenantStorage.run({ tenantId: 'org-b' }, () => service.start(otherPrincipal)),
    ).toEqual({
      ok: false,
      error: { code: 'workspace_in_use' },
    });
    await scoped(() => storage.disconnect(installed.value.workspaceId));
    expect(
      await tenantStorage.run({ tenantId: 'org-b' }, () => service.start(otherPrincipal)),
    ).toEqual({
      ok: false,
      error: { code: 'workspace_in_use' },
    });
    if (installedSecond.ok)
      await scoped(() => storage.disconnect(installedSecond.value.workspaceId));
    expect(
      await tenantStorage.run({ tenantId: 'org-b' }, () => service.start(otherPrincipal)),
    ).toMatchObject({ ok: true });
  });

  it('rejects a cross-tenant callback even when both attempts started before installation', async () => {
    const first = await start();
    const otherPrincipal = { id: '000000000000000000000002', tenantId: 'org-b' };
    const secondResult = await tenantStorage.run({ tenantId: 'org-b' }, () =>
      service.start(otherPrincipal),
    );
    if (!secondResult.ok) throw new Error(secondResult.error.code);
    const state = new URL(secondResult.value.url).searchParams.get('state')!;
    const pending = await service.flow(state);
    const secondFlow = await tenantStorage.run({ tenantId: 'org-b' }, () =>
      service.claim(pending!),
    );
    expect((await scoped(() => service.finish(first.flow, 'first-code', signedIn))).ok).toBe(true);
    request.mockImplementationOnce(async () =>
      reply({ ...grant, team: { id: 'TSECOND', name: 'Another workspace' } }),
    );
    expect(
      await tenantStorage.run({ tenantId: 'org-b' }, () =>
        service.finish(secondFlow!, 'second-code', signedIn),
      ),
    ).toEqual({
      ok: false,
      error: { code: 'workspace_in_use' },
    });
    expect((await scoped(() => storage.list())).workspaces).toHaveLength(1);
    expect(
      (await tenantStorage.run({ tenantId: 'org-b' }, () => storage.list())).workspaces,
    ).toEqual([]);
  });

  it('rejects missing scopes and never stores the returned credential', async () => {
    const { flow } = await start();
    request.mockImplementationOnce(async () => reply({ ...grant, scope: 'chat:write' }));
    expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toEqual({
      ok: false,
      error: { code: 'missing_scopes' },
    });
    expect((await scoped(() => storage.list())).workspaces).toEqual([]);
  });

  it('requests the Slack email scope only when verified link matching is enabled', async () => {
    const requestedScopes = (url: string) => new URL(url).searchParams.get('scope')?.split(',');
    expect(requestedScopes((await start()).url)).not.toContain('users:read.email');

    app = { ...app!, requireSlackLinkEmailMatch: true };
    const { flow, url } = await start();
    expect(requestedScopes(url)).toContain('users:read.email');
    expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toEqual({
      ok: false,
      error: { code: 'missing_scopes' },
    });
  });

  describe('with native sessions', () => {
    const sessionScopes = slackWorkspaceBotScopes(true);
    const requested = (url: string) => new URL(url).searchParams.get('scope')?.split(',');
    const installWithout = async () => {
      const { flow } = await start();
      const installed = await scoped(() => service.finish(flow, 'test-code', signedIn));
      if (!installed.ok) throw new Error(installed.error.code);
      return installed.value.workspaceId;
    };
    const read = async (workspaceId: string) => {
      const listed = await http()
        .get('/workspaces')
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a')
        .expect(200);
      const detail = await http()
        .get(`/workspaces/${workspaceId}`)
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a')
        .expect(200);
      expect(listed.body.workspaces).toEqual([detail.body.workspace]);
      return detail.body.workspace;
    };

    it('asks Slack for the agent scope only while they are on', async () => {
      expect(requested((await start()).url)).toEqual(slackWorkspaceBotScopes(false));
      app = { ...app!, nativeSessions: true };
      expect(requested((await start()).url)).toEqual(sessionScopes);
    });

    it('refuses an installation without the agent scope while they are on', async () => {
      app = { ...app!, nativeSessions: true };
      const { flow } = await start();
      expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toEqual({
        ok: false,
        error: { code: 'missing_scopes' },
      });
      expect((await scoped(() => storage.list())).workspaces).toEqual([]);
      const second = await start();
      request.mockImplementationOnce(async () =>
        reply({ ...grant, scope: sessionScopes.join(',') }),
      );
      const installed = await scoped(() => service.finish(second.flow, 'test-code', signedIn));
      expect(installed).toMatchObject({ ok: true, value: { scopes: sessionScopes } });
    });

    it('keeps an earlier installation without the agent scope working while they are off', async () => {
      const workspaceId = await installWithout();
      const workspace = await read(workspaceId);
      expect(workspace).toMatchObject({ status: 'active', scopes: slackWorkspaceBotScopes(false) });
      expect(workspace).not.toHaveProperty('missingScopes');
    });

    it('names the agent scope an earlier installation lacks once they are on, until it is reconnected', async () => {
      const workspaceId = await installWithout();
      app = { ...app!, nativeSessions: true };
      expect(await read(workspaceId)).toMatchObject({ missingScopes: ['assistant:write'] });
      const { flow } = await start(workspaceId);
      request.mockImplementationOnce(async () =>
        reply({ ...grant, scope: sessionScopes.join(',') }),
      );
      expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toMatchObject({
        ok: true,
      });
      expect(await read(workspaceId)).not.toHaveProperty('missingScopes');
    });

    it('names no missing scope for a disconnected installation', async () => {
      const workspaceId = await installWithout();
      await scoped(() => storage.disconnect(workspaceId));
      app = { ...app!, nativeSessions: true };
      const workspace = await read(workspaceId);
      expect(workspace.status).toBe('disconnected');
      expect(workspace).not.toHaveProperty('missingScopes');
    });
  });

  it('rejects org-wide or rotating grants rather than installing a credential it cannot maintain', async () => {
    const { flow } = await start();
    request.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ ...grant, expires_in: 3600, refresh_token: 'test-refresh' })),
    );
    expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toEqual({
      ok: false,
      error: { code: 'unsupported_installation' },
    });
    expect((await scoped(() => storage.list())).workspaces).toEqual([]);
  });

  it('reports an org-wide Slack grant with a null workspace as unsupported', async () => {
    const { flow } = await start();
    request.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            ...grant,
            team: null,
            is_enterprise_install: true,
          }),
        ),
    );
    expect(await scoped(() => service.finish(flow, 'test-code', signedIn))).toEqual({
      ok: false,
      error: { code: 'unsupported_installation' },
    });
    expect((await scoped(() => storage.list())).workspaces).toEqual([]);
  });

  it('disconnect overtaking the Slack response prevents a delayed callback restoring access', async () => {
    const initial = await start();
    const installed = await scoped(() => service.finish(initial.flow, 'initial-code', signedIn));
    if (!installed.ok) throw new Error('Setup failed');
    const late = await start(installed.value.workspaceId);
    request.mockImplementationOnce(async () => {
      await scoped(() => storage.disconnect(installed.value.workspaceId));
      return reply();
    });
    expect(await scoped(() => service.finish(late.flow, 'late-code', signedIn))).toEqual({
      ok: false,
      error: { code: 'stale_install' },
    });
    expect(
      (await scoped(() => storage.read(installed.value.workspaceId)))?.encryptedBotToken,
    ).toBeUndefined();
  });

  it('does not turn a provider outage into missing credentials or expose its response', async () => {
    const { flow } = await start();
    request.mockImplementationOnce(
      async () => new Response('private-provider-error', { status: 503 }),
    );
    await expect(scoped(() => service.finish(flow, 'test-code', signedIn))).rejects.toThrow(
      'Slack OAuth service unavailable',
    );
    expect((await scoped(() => storage.list())).workspaces).toEqual([]);
  });

  function http(runtime?: ReturnType<typeof createSlackWorkspaceHandlers>) {
    const server = express();
    server.use(express.json());
    server.use((req, res, next) => capabilityContextMiddleware(req as ServerRequest, res, next));
    server.use((req, _res, next) => {
      const pairs = (req.get('cookie') ?? '').split(';').map((pair) => pair.trim().split('='));
      req.cookies = Object.fromEntries(pairs.filter(([name]) => name));
      next();
    });
    server.use(
      session({ secret: 'test', resave: false, saveUninitialized: false, store: sessions }),
    );
    server.post('/openid/signin', (req, res) => {
      Object.assign(req.session, { openidTokens: openid });
      res.sendStatus(204);
    });
    server.use((req, _res, next) => {
      if (req.header('x-test-user'))
        Object.assign(req, {
          authStrategy: req.header('x-test-strategy') ?? 'jwt',
          user: {
            id: principal.id,
            role: 'WORKSPACE_ADMIN',
            tenantId: req.header('x-test-user-tenant') || 'org-a',
          },
        });
      tenantStorage.run({ tenantId: req.header('x-test-tenant') }, async () => next());
    });
    const handlers =
      runtime ??
      createSlackWorkspaceHandlers({
        service,
        storage,
        audit: { recordAuditEntry: async () => true, logger: { error: jest.fn() } },
        readConfig: async () => ({}) as AppConfig,
        canManage,
        browserSessions: createDiscordBrowserSessionStorage(db),
        sessionSecret: 'slack-workspace-test-secret',
        publicBaseUrl: 'https://chat.example/base',
        clientBaseUrl: 'https://client.example/librechat',
        settings: async () => ({
          configured: Boolean(app),
          nativeSessions: app?.nativeSessions ?? false,
          appId: app?.appId,
          pageSize: 50,
          maxBotManagers: 50,
          setup: {
            redirectUri: 'https://gateway.example/oauth/slack/workspaces/callback',
            eventsBaseUrl: 'https://gateway.example/slack/events',
            interactionsBaseUrl: 'https://gateway.example/slack/interactions',
            commandsBaseUrl: 'https://gateway.example/slack/commands',
          },
        }),
        logError: jest.fn(),
      });
    server.get('/workspaces', handlers.list);
    server.get('/workspaces/apps', handlers.apps);
    server.put('/workspaces/apps', handlers.configureApp);
    server.post('/workspaces/apps/setup', handlers.openSetup);
    server.post('/workspaces/apps/:appId/remove', handlers.removeApp);
    server.get('/workspaces/:workspaceId/managers', handlers.managers);
    server.get('/workspaces/:workspaceId/managers/search', handlers.searchManagers);
    const legacyPeople = createPeoplePickerAccess({
      getRoleByName: async () => ({
        permissions: { [PermissionTypes.PEOPLE_PICKER]: { [Permissions.VIEW_USERS]: false } },
      }),
    });
    server.get(
      '/legacy/people',
      async (req, res, next) => {
        await legacyPeople(req, res, next);
      },
      (_req, res) => {
        res.json({ results: [] });
      },
    );
    server.put('/workspaces/:workspaceId/managers', handlers.updateManagers);
    server.get('/workspaces/:workspaceId', handlers.get);
    server.delete('/workspaces/:workspaceId', handlers.disconnect);
    server.post('/workspaces/:workspaceId/remove', handlers.remove);
    server.post('/workspaces/connect', setOAuthSession, handlers.connect);
    server.delete('/workspaces/attempts/:flowId', handlers.cancel);
    server.get('/api/channels/workspaces/oauth/callback', handlers.callback);
    return supertest(server);
  }

  /** The handlers as the server builds them, with what a gateway reports left to the test. */
  const built = (gateway: () => SlackGatewayState) => {
    const runtime = createSlackWorkspaceRuntime({
      storage,
      audit: { recordAuditEntry: async () => true, logger: { error: jest.fn() } },
      publicBaseUrl: 'https://api.example',
      clientBaseUrl: 'https://chat.example',
      readAppConfig: async () => ({
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: {
          agents: {
            channels: channelConfigSchema.parse({
              enabled: true,
              transport: 'webhook',
              slackApp: { enabled: true },
            }),
          },
        },
      }),
      findUser: async () => ({ ...principal, role: 'WORKSPACE_ADMIN' }),
      isPrincipalActive: async () => true,
      hasCapability: async () => true,
      gateway: async () => gateway(),
      browserSessions: createDiscordBrowserSessionStorage(db),
      sessionSecret: 'slack-workspace-test-secret',
      fetch: request,
      logError: jest.fn(),
    });
    return runtime;
  };

  it('puts the callback addresses in the first link once the gateway can read them', async () => {
    let reads = false;
    const runtime = built(() => ({ seen: true, addressed: reads, outdated: !reads }));
    const manifest = async () =>
      (
        await http(runtime)
          .get('/workspaces/apps')
          .set('x-test-user', 'yes')
          .set('x-test-tenant', 'org-a')
          .expect(200)
      ).body.setup.manifest;
    expect((await manifest()).settings).not.toHaveProperty('event_subscriptions');
    reads = true;
    const full = await manifest();
    expect(full.settings.event_subscriptions.request_url).toBe(
      'https://api.example/slack/events/org-a',
    );
    expect(full.settings.interactivity.request_url).toBe(
      'https://api.example/slack/interactions/org-a',
    );
    expect(full.features.slash_commands[0].url).toBe('https://api.example/slack/commands/org-a');
  });

  it('says a gateway is old beside a current one, and nothing of its age once none checks in', async () => {
    let state: SlackGatewayState = { seen: true, addressed: true, outdated: true };
    const runtime = built(() => state);
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'code', signedIn));
    if (!installed.ok) throw new Error(installed.error.code);
    const detail = async () =>
      (
        await http(runtime)
          .get(`/workspaces/${installed.value.workspaceId}`)
          .set('x-test-user', 'yes')
          .set('x-test-tenant', 'org-a')
          .expect(200)
      ).body;
    expect(await detail()).toMatchObject({ gatewaySeen: true, gatewayOutdated: true });
    state = { seen: false, addressed: false, outdated: false };
    expect(await detail()).toMatchObject({ gatewaySeen: false });
    expect(await detail()).not.toHaveProperty('gatewayOutdated');
    state = { seen: true, addressed: true, outdated: false };
    expect(await detail()).not.toHaveProperty('gatewayOutdated');
  });

  it('keeps when Slack last accepted an answer until the signing secret changes', async () => {
    const save = (signingSecret: string, expectedRevision?: string) =>
      scoped(() =>
        service.configureApp(principal, {
          appId: 'A123',
          clientId: '123.456',
          clientSecret: 'test-client-secret',
          signingSecret,
          expectedRevision,
        }),
      );
    const saved = await save('first-signing-secret');
    if (!saved.ok) throw new Error(saved.error.code);
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'code', signedIn));
    if (!installed.ok) throw new Error(installed.error.code);
    const { workspaceId } = installed.value;
    const answered = () =>
      scoped(async () => (await storage.metadata(workspaceId, principal.id))?.lastAnswerAt);
    const at = Date.now();
    await scoped(() => storage.markAnswer(workspaceId, new Date(at), 60_000));
    await scoped(() => storage.markAnswer(workspaceId, new Date(at + 30_000), 60_000));
    expect(await answered()).toBe(new Date(at).toISOString());
    await scoped(() => storage.markAnswer(workspaceId, new Date(at + 90_000), 60_000));
    expect(await answered()).toBe(new Date(at + 90_000).toISOString());
    /* The server's marker, with its write awaited. */
    let written = Promise.resolve();
    const mark = createSlackAnswerMarker(
      { markAnswer: (...args) => (written = storage.markAnswer(...args)) },
      jest.fn(),
      () => at + 120_000,
    );
    const marked = async () => {
      await scoped(async () => {
        mark(workspaceId);
        await written;
      });
      return answered();
    };
    await marked();
    expect((await save('next-signing-secret', saved.value.revision)).ok).toBe(true);
    expect(await answered()).toBeUndefined();
    expect(await marked()).toBe(new Date(at + 120_000).toISOString());
  });

  it('lets a capability-authorized workspace admin find and grant managers without legacy people-picker access', async () => {
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'code', signedIn));
    if (!installed.ok) throw new Error(installed.error.code);
    const workspaceId = installed.value.workspaceId;
    const bob = '000000000000000000000002';
    await runAsSystem(() =>
      db.models.User.create([
        {
          _id: principal.id,
          email: 'admin@example.com',
          role: 'WORKSPACE_ADMIN',
          tenantId: 'org-a',
        },
        {
          _id: '000000000000000000000003',
          email: 'foreign@example.com',
          name: 'Bob foreign',
          tenantId: 'org-b',
        },
        {
          _id: '000000000000000000000000',
          email: 'erasing@example.com',
          name: 'Bob erasing',
          tenantId: 'org-a',
          agentTriggerDeletionStartedAt: new Date(),
        },
        { _id: bob, email: 'bob@example.com', name: 'Bob', tenantId: 'org-a' },
      ]),
    );
    let allowed = true;
    const runtime = createSlackWorkspaceRuntime({
      audit: { recordAuditEntry: async () => true, logger: { error: jest.fn() } },
      browserSessions: createDiscordBrowserSessionStorage(db),
      sessionSecret: 'slack-workspace-test-secret',
      storage,
      publicBaseUrl: 'https://api.example',
      clientBaseUrl: 'https://chat.example',
      readAppConfig: async () => ({
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: {
          agents: {
            channels: channelConfigSchema.parse({
              enabled: true,
              transport: 'webhook',
              maxMetadataPageSize: 1,
              slackApp: { enabled: true },
            }),
          },
        },
      }),
      findUser: async () => ({ ...principal, role: 'WORKSPACE_ADMIN' }),
      isPrincipalActive: async () => true,
      hasCapability: async () => allowed,
      fetch: request,
      logError: jest.fn(),
    });
    const get = (path: string) =>
      http(runtime).get(path).set('x-test-user', 'yes').set('x-test-tenant', 'org-a');
    await get('/legacy/people?types=user&q=bo').expect(403);
    const found = await get(`/workspaces/${workspaceId}/managers/search?q=bo`).expect(200);
    expect(found.body).toEqual([{ id: bob, name: 'Bob', email: 'bob@example.com' }]);
    expect(JSON.stringify(found.body)).not.toMatch(/tenantId|password|encrypted|role/);
    await get(`/workspaces/${workspaceId}/managers/search?q=b`).expect(400);
    await get(`/workspaces/${workspaceId}/managers/search?q=bo&types=role`).expect(400);
    await get('/workspaces/missing/managers/search?q=bo').expect(404);
    const metadata = await scoped(() => storage.metadata(workspaceId));
    await http(runtime)
      .put(`/workspaces/${workspaceId}/managers`)
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .send({ revision: metadata!.revision, userIds: [bob] })
      .expect(200);
    allowed = false;
    await get(`/workspaces/${workspaceId}/managers/search?q=bo`).expect(403);
    await get(`/workspaces/${workspaceId}/managers`).expect(403);
  });

  it('keeps manager grants admin-only, tenant-local, bounded and revision checked', async () => {
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'code', signedIn));
    if (!installed.ok) throw new Error(installed.error.code);
    const id = installed.value.workspaceId;
    const userId = '000000000000000000000002';
    await scoped(async () => {
      await db.models.User.create([
        { _id: principal.id, email: 'admin@example.com' },
        { _id: userId, email: 'member@example.com', name: 'Member' },
      ]);
    });
    const get = () =>
      http()
        .get(`/workspaces/${id}/managers`)
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a');
    const put = (body: object) =>
      http()
        .put(`/workspaces/${id}/managers`)
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a')
        .send(body);
    await http().get(`/workspaces/${id}/managers`).expect(401);
    const initial = (await get().expect(200)).body;
    /* Whoever set the workspace up is on the list. */
    expect(initial).toMatchObject({ managers: [{ id: principal.id }], maxManagers: 50 });
    canManage.mockResolvedValue(false);
    await get().expect(403);
    await put({ revision: initial.revision, userIds: [userId] }).expect(403);
    canManage.mockResolvedValue(true);
    await put({ revision: initial.revision, userIds: [userId], role: 'admin' }).expect(400);
    await put({ revision: initial.revision, userIds: ['000000000000000000000099'] }).expect(409);
    const saved = (await put({ revision: initial.revision, userIds: [userId] }).expect(200)).body;
    expect(saved.revision).not.toBe(initial.revision);
    await put({ revision: initial.revision, userIds: [] }).expect(409);
    const listed = (await get().expect(200)).body;
    expect(listed.managers).toEqual([{ id: userId, name: 'Member', email: 'member@example.com' }]);
    const detail = () =>
      http().get(`/workspaces/${id}`).set('x-test-user', 'yes').set('x-test-tenant', 'org-a');
    canManage.mockResolvedValue(false);
    await detail().expect(404);
    canManage.mockResolvedValue(true);
    await put({ revision: listed.revision, userIds: [userId, principal.id] }).expect(200);
    canManage.mockResolvedValue(false);
    expect((await detail().expect(200)).body.workspace.canManageBot).toBe(true);
    canManage.mockResolvedValue(true);
    expect(JSON.stringify(listed)).not.toMatch(/xoxb-test-only|encrypted|secret/);
    await http()
      .get(`/workspaces/${id}/managers`)
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-b')
      .expect(403);
  });

  it('requires fresh same-tenant admin authority to register an app and never echoes secrets', async () => {
    const input = {
      appId: 'A123',
      clientId: '123.456',
      name: 'Help (desk)',
      clientSecret: 'private-client',
      signingSecret: 'private-signing',
    };
    await http().put('/workspaces/apps').send(input).expect(401);
    await http()
      .put('/workspaces/apps')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-b')
      .send(input)
      .expect(403);
    canManage.mockResolvedValueOnce(false);
    await http()
      .put('/workspaces/apps')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .send(input)
      .expect(403);
    expect(await scoped(() => storage.app('A123'))).toBeNull();
    const open = () =>
      http().post('/workspaces/apps/setup').set('x-test-user', 'yes').set('x-test-tenant', 'org-a');
    await http().post('/workspaces/apps/setup').expect(401);
    canManage.mockResolvedValueOnce(false);
    await open().expect(403);
    expect(await db.models.SlackSetup.countDocuments()).toBe(0);
    await open().expect(204);
    expect(await db.models.SlackSetup.findOne().lean()).toMatchObject({ partition: 'org-a' });
    const saved = await http()
      .put('/workspaces/apps')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .send(input)
      .expect(200);
    expect(saved.body).toMatchObject({ appId: 'A123', clientId: '123.456' });
    expect(JSON.stringify(saved.body)).not.toContain('private-');
    const listed = await http()
      .get('/workspaces/apps')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .expect(200);
    expect(listed.body.apps).toEqual([{ ...saved.body, manifest: expect.any(Object) }]);
    const { manifest } = listed.body.apps[0];
    expect(manifest.display_information.name).toBe('Help desk');
    canManage.mockResolvedValueOnce(false);
    const member = await http()
      .get('/workspaces/apps')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .expect(200);
    expect(member.body).toEqual({ configured: true, canManage: false, apps: [] });
    expect(manifest.features.slash_commands).toEqual([
      expect.objectContaining({
        command: '/agent',
        url: 'https://gateway.example/slack/commands/org-a/A123',
      }),
    ]);
    expect(
      manifest.features.shortcuts.map((item: { callback_id: string }) => item.callback_id),
    ).toEqual(['librechat_ask', 'librechat_summarize_thread']);
    expect(manifest.settings.interactivity.request_url).toBe(
      'https://gateway.example/slack/interactions/org-a/A123',
    );
    expect(JSON.stringify(listed.body)).not.toContain('private-');
    await http()
      .put('/workspaces/apps')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .send(input)
      .expect(409);
    await http()
      .post('/workspaces/apps/A123/remove')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .send({ revision: saved.body.revision })
      .expect(204);
    expect(await scoped(() => storage.app('A123'))).toBeNull();
  });

  it('accepts app display-name edits without secrets and rejects incomplete creates', async () => {
    const put = (input: object) =>
      http()
        .put('/workspaces/apps')
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a')
        .send(input);
    await put({ appId: 'A123', clientId: '123.456', name: 'Incomplete' }).expect(400);
    const created = await put({
      appId: 'A123',
      clientId: '123.456',
      name: ' Support ',
      clientSecret: 'private-client',
      signingSecret: 'private-signing',
    }).expect(200);
    const edited = await put({
      appId: 'A123',
      clientId: '123.456',
      name: 'Help desk',
      expectedRevision: created.body.revision,
    }).expect(200);
    expect(edited.body.name).toBe('Help desk');
    expect(JSON.stringify(edited.body)).not.toMatch(/private-|encrypted/);
    await put({
      appId: 'A123',
      clientId: '123.456',
      signingSecret: '',
      expectedRevision: edited.body.revision,
    }).expect(400);
    await put({
      appId: 'A123',
      clientId: '123.456',
      name: 'Stale',
      expectedRevision: created.body.revision,
    }).expect(409);
    const cleared = await put({
      appId: 'A123',
      clientId: '123.456',
      name: '',
      expectedRevision: edited.body.revision,
    }).expect(200);
    expect(cleared.body).not.toHaveProperty('name');
  });

  it('refuses a stale disconnect confirmation after another administrator reconnects', async () => {
    const { flow } = await start();
    const first = await scoped(() => service.finish(flow, 'first-code', signedIn));
    if (!first.ok) throw new Error(first.error.code);
    const secondFlow = await start(first.value.workspaceId);
    const second = await scoped(() => service.finish(secondFlow.flow, 'second-code', signedIn));
    if (!second.ok) throw new Error(second.error.code);
    expect(second.value.workspaceId).toBe(first.value.workspaceId);
    const disconnect = (revision?: string) =>
      http()
        .delete(`/workspaces/${first.value.workspaceId}`)
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a')
        .send(revision ? { revision } : {});
    await disconnect().expect(400);
    await disconnect(first.value.revision).expect(409);
    expect((await scoped(() => storage.metadata(first.value.workspaceId)))?.revision).toBe(
      second.value.revision,
    );
    expect((await scoped(() => storage.metadata(first.value.workspaceId)))?.status).toBe('active');
    await disconnect(second.value.revision).expect(204);
    expect((await scoped(() => storage.metadata(first.value.workspaceId)))?.status).toBe(
      'disconnected',
    );
  });

  it('requires current tenant-admin authority and a disconnected revision to remove a workspace', async () => {
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'code', signedIn));
    if (!installed.ok) throw new Error(installed.error.code);
    const { workspaceId, revision } = installed.value;
    const remove = (body: object, tenant = 'org-a') =>
      http()
        .post(`/workspaces/${workspaceId}/remove`)
        .set('x-test-user', 'yes')
        .set('x-test-tenant', tenant)
        .set('x-test-user-tenant', tenant)
        .send(body);
    await remove({}).expect(400);
    await remove({ revision }).expect(409);
    await scoped(() => storage.disconnect(workspaceId, revision));
    const retired = await scoped(() => storage.read(workspaceId));
    await remove({ revision: retired!.revision }, 'org-b').expect(409);
    canManage.mockResolvedValue(false);
    await remove({ revision: retired!.revision }).expect(403);
    canManage.mockResolvedValue(true);
    await remove({ revision }).expect(409);
    await remove({ revision: retired!.revision }).expect(204);
    expect((await scoped(() => storage.list())).workspaces).toEqual([]);
  });

  it('returns one saved workspace as credential-free tenant metadata', async () => {
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'test-code', signedIn));
    if (!installed.ok) throw new Error(installed.error.code);
    const response = await http()
      .get(`/workspaces/${installed.value.workspaceId}`)
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .expect(200);
    expect(response.body).toMatchObject({
      configured: true,
      canManage: true,
      workspace: { workspaceId: installed.value.workspaceId, teamName: 'Test workspace' },
    });
    expect(JSON.stringify(response.body)).not.toMatch(
      /xoxb-test-only|encrypted|clientSecret|signingSecret/,
    );
    await http()
      .get(`/workspaces/${installed.value.workspaceId}`)
      .set('x-test-user', 'yes')
      .set('x-test-user-tenant', 'org-b')
      .set('x-test-tenant', 'org-b')
      .expect(404);
  });

  it('returns the saved app name in permitted browser workspace metadata without credentials', async () => {
    await scoped(() =>
      service.configureApp(principal, {
        appId: 'A123',
        clientId: '123.456',
        name: 'Support bot',
        clientSecret: 'private-client',
        signingSecret: 'private-signing',
      }),
    );
    const { flow } = await start();
    const installed = await scoped(() => service.finish(flow, 'test-code', signedIn));
    if (!installed.ok) throw new Error(installed.error.code);
    const browserGet = (path: string) =>
      http().get(path).set('x-test-user', 'yes').set('x-test-tenant', 'org-a');
    const listed = await browserGet('/workspaces').expect(200);
    expect(listed.body.workspaces[0].appName).toBe('Support bot');
    const detail = await browserGet(`/workspaces/${installed.value.workspaceId}`).expect(200);
    expect(detail.body.workspace.appName).toBe('Support bot');
    expect(JSON.stringify([listed.body, detail.body])).not.toMatch(
      /private-|encrypted|clientId|clientSecret|signingSecret/,
    );
    await http()
      .get(`/workspaces/${installed.value.workspaceId}`)
      .set('x-test-user', 'yes')
      .set('x-test-user-tenant', 'org-b')
      .set('x-test-tenant', 'org-b')
      .expect(404);
    canManage.mockResolvedValue(false);
    await scoped(() => db.models.User.create({ _id: principal.id, email: 'admin@example.com' }));
    /* Whoever set the workspace up manages it without being a Slack administrator. */
    expect((await browserGet('/workspaces').expect(200)).body.workspaces).toHaveLength(1);
    const { workspaceId } = installed.value;
    await scoped(async () => {
      const current = await storage.botManagers(workspaceId);
      const emptied = await storage.setBotManagers({
        workspaceId,
        revision: current!.revision,
        userIds: [],
        actorId: principal.id,
        maxManagers: 50,
      });
      expect(emptied.ok).toBe(true);
    });
    expect((await browserGet('/workspaces').expect(200)).body.workspaces).toEqual([]);
    await browserGet(`/workspaces/${installed.value.workspaceId}`).expect(404);
  });

  it('requires a signed-in same-tenant principal on browser management routes', async () => {
    const anonymous = await http().get('/workspaces').expect(401);
    expect(anonymous.body).toEqual({ ok: false, error: { code: 'forbidden' } });
    await http()
      .get('/workspaces')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-b')
      .expect(403);
  });

  it('uses organization app credentials with deployment policy and fresh admin capabilities', async () => {
    const config: AppConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      endpoints: {
        agents: {
          channels: channelConfigSchema.parse({
            enabled: true,
            transport: 'webhook',
            slackApp: {
              enabled: true,
            },
          }),
        },
      },
    };
    const readAppConfig = jest.fn(async () => config);
    await scoped(async () =>
      storage.configureApp(
        {
          appId: 'A123',
          clientId: '123.456',
          encryptedClientSecret: await encryptCredential('test-secret'),
          encryptedSigningSecret: await encryptCredential('test-signature'),
        },
        principal.id,
      ),
    );
    const findUser = jest.fn(async () => ({ tenantId: 'org-a', role: 'ADMIN' }));
    const isPrincipalActive = jest.fn(async () => true);
    const hasCapability = jest.fn(async () => true);
    const runtime = createSlackWorkspaceRuntime({
      audit: { recordAuditEntry: async () => true, logger: { error: jest.fn() } },
      browserSessions: createDiscordBrowserSessionStorage(db),
      sessionSecret: 'slack-workspace-test-secret',
      storage,
      readAppConfig,
      findUser,
      isPrincipalActive,
      hasCapability,
      publicBaseUrl: 'https://chat.example/base',
      clientBaseUrl: 'https://client.example/librechat',
      fetch: request,
      logError: jest.fn(),
    });
    const initial = await http(runtime)
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', refreshCookie)
      .send({ appId: 'A123' })
      .expect(200);
    expect(readAppConfig).toHaveBeenCalledWith({ baseOnly: true, failClosed: true });
    const destination = new URL(initial.body.url);
    expect(destination.searchParams.get('redirect_uri')).toBe(
      'https://chat.example/base/api/channels/workspaces/oauth/callback',
    );
    expect(hasCapability).toHaveBeenCalledTimes(2);
    hasCapability.mockResolvedValue(false);
    const denied = await http(runtime)
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', refreshCookie)
      .send({})
      .expect(403);
    expect(denied.body.error.code).toBe('forbidden');
    expect(findUser).toHaveBeenCalledTimes(2);
    findUser.mockResolvedValue({ tenantId: 'org-b', role: 'ADMIN' });
    hasCapability.mockResolvedValue(true).mockClear();
    await http(runtime)
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', refreshCookie)
      .send({})
      .expect(403);
    expect(hasCapability).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['capability', 'principal'])(
    'honors %s revocation during Slack exchange despite an ambient request cache',
    async (revocation) => {
      await scoped(async () =>
        storage.configureApp(
          {
            appId: 'A123',
            clientId: '123.456',
            encryptedClientSecret: await encryptCredential('test-client-secret'),
            encryptedSigningSecret: await encryptCredential('test-signing-secret'),
          },
          principal.id,
        ),
      );
      let revoked = false;
      const checks = generateCapabilityCheck({
        getUserPrincipals: async () => [
          {
            principalType: PrincipalType.USER,
            principalId: revocation === 'principal' && revoked ? 'revoked-principal' : principal.id,
          },
        ],
        hasCapabilityForPrincipals: async ({ principals }) =>
          !(revocation === 'capability' && revoked) &&
          principals.some((entry) => entry.principalId === principal.id),
      });
      const runtime = createSlackWorkspaceRuntime({
        audit: { recordAuditEntry: async () => true, logger: { error: jest.fn() } },
        browserSessions: createDiscordBrowserSessionStorage(db),
        sessionSecret: 'slack-workspace-test-secret',
        storage,
        readAppConfig: async () =>
          ({
            endpoints: {
              agents: {
                channels: {
                  enabled: true,
                  transport: 'webhook',
                  slackApp: { enabled: true },
                },
              },
            },
          }) as AppConfig,
        findUser: async () => ({ tenantId: 'org-a', role: 'ADMIN' }),
        isPrincipalActive: async () => true,
        hasCapability: checks.hasCapability,
        publicBaseUrl: 'https://chat.example/base',
        clientBaseUrl: 'https://client.example/librechat',
        fetch: request,
        logError: jest.fn(),
      });
      const started = await http(runtime)
        .post('/workspaces/connect')
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a')
        .set('Cookie', refreshCookie)
        .send({ appId: 'A123' })
        .expect(200);
      request.mockImplementationOnce(async () => {
        revoked = true;
        return reply({
          ...grant,
          scope: [...slackWorkspaceBotScopes(false), 'assistant:write'].join(','),
        });
      });
      const result = await http(runtime)
        .get('/api/channels/workspaces/oauth/callback')
        .set('Cookie', browserCookies(started).join('; '))
        .query({ state: new URL(started.body.url).searchParams.get('state'), code: 'test-code' })
        .expect(302);
      expect(result.headers.location).toContain('error=slack_forbidden');
      expect(request).toHaveBeenCalledTimes(1);
      expect((await scoped(() => storage.list())).workspaces).toEqual([]);
    },
  );

  it.each([
    { action: 'list', label: 'YAML open, env closed', yaml: false, env: 'true', allowed: true },
    { action: 'list', label: 'YAML closed, env open', yaml: true, env: 'false', allowed: false },
    {
      action: 'list',
      label: 'config unreadable',
      yaml: 'error' as const,
      env: 'false',
      allowed: false,
    },
    {
      action: 'installer',
      label: 'YAML open, env closed',
      yaml: false,
      env: 'true',
      allowed: true,
    },
    {
      action: 'installer',
      label: 'YAML closed, env open',
      yaml: true,
      env: 'false',
      allowed: false,
    },
    {
      action: 'installer',
      label: 'config unreadable',
      yaml: 'error' as const,
      env: 'false',
      allowed: false,
    },
  ])(
    'applies the organization audit policy on $action when audit is down ($label)',
    async ({ action, yaml, env, allowed }) => {
      const savedEnv = process.env.AUDIT_LOG_FAIL_CLOSED;
      process.env.AUDIT_LOG_FAIL_CLOSED = env;
      try {
        await scoped(async () =>
          storage.configureApp(
            {
              appId: 'A123',
              clientId: '123.456',
              encryptedClientSecret: await encryptCredential('test-client-secret'),
              encryptedSigningSecret: await encryptCredential('test-signing-secret'),
            },
            principal.id,
          ),
        );
        type ReadOptions = Parameters<
          Parameters<typeof createSlackWorkspaceRuntime>[0]['readAppConfig']
        >[0];
        const readCalls: Array<ReadOptions> = [];
        const baseAppConfig = {
          endpoints: {
            agents: {
              channels: { enabled: true, transport: 'webhook', slackApp: { enabled: true } },
            },
          },
        };
        const readAppConfig = jest.fn(async (options?: ReadOptions) => {
          readCalls.push(options);
          if (options?.baseOnly) return baseAppConfig as AppConfig;
          if (yaml === 'error') throw new Error('config unavailable');
          return { ...baseAppConfig, config: { audit: { failClosed: yaml } } } as AppConfig;
        });
        const runtime = createSlackWorkspaceRuntime({
          storage,
          audit: {
            recordAuditEntry: async () => {
              throw new Error('audit unavailable');
            },
            logger: { error: jest.fn() },
          },
          browserSessions: createDiscordBrowserSessionStorage(db),
          sessionSecret: 'slack-workspace-test-secret',
          readAppConfig,
          findUser: async () => ({ tenantId: 'org-a', role: 'ADMIN' }),
          isPrincipalActive: async () => true,
          hasCapability: async () => true,
          publicBaseUrl: 'https://chat.example/base',
          clientBaseUrl: 'https://client.example/librechat',
          fetch: async () =>
            reply({
              ...grant,
              scope: [...slackWorkspaceBotScopes(false), 'assistant:write'].join(','),
            }),
          logError: jest.fn(),
        });

        if (action === 'list') {
          const addedUser = new mongoose.Types.ObjectId().toString();
          await scoped(() =>
            db.models.User.create([
              { _id: principal.id, email: 'admin@example.com' },
              { _id: addedUser, email: 'added@example.com' },
            ]),
          );
          const flow = await scoped(async () => {
            await storage.startInstall({
              stateHash: 'audit-policy-flow',
              userId: principal.id,
              appId: 'A123',
              clientId: '123.456',
              expiresAt: new Date(Date.now() + 60_000),
            });
            return storage.claimInstall('audit-policy-flow', principal.id, new Date());
          });
          const installed = await scoped(() =>
            storage.completeInstall(
              'audit-policy-flow',
              flow!.callbackId,
              {
                appId: 'A123',
                teamId: 'T123',
                teamName: 'Acme',
                botUserId: 'U999',
                scopes: [...slackWorkspaceBotScopes(false)],
                encryptedBotToken: 'enc-token',
              },
              new Date(),
            ),
          );
          if (!installed.ok) throw new Error(installed.code);
          const { workspaceId, revision } = installed.workspace;
          const res = await http(runtime)
            .put(`/workspaces/${workspaceId}/managers`)
            .set('x-test-user', 'yes')
            .set('x-test-tenant', 'org-a')
            .send({ revision, userIds: [principal.id, addedUser] });
          expect(res.status).toBe(allowed ? 200 : 503);
          const managers = (await scoped(() => storage.botManagers(workspaceId)))!.managers.map(
            (m) => m.id,
          );
          expect(managers.includes(addedUser)).toBe(allowed);
          expect(readCalls).toEqual(
            expect.arrayContaining([expect.objectContaining({ tenantId: 'org-a' })]),
          );
          return;
        }

        const started = await http(runtime)
          .post('/workspaces/connect')
          .set('x-test-user', 'yes')
          .set('x-test-tenant', 'org-a')
          .set('Cookie', refreshCookie)
          .send({ appId: 'A123' })
          .expect(200);
        const result = await http(runtime)
          .get('/api/channels/workspaces/oauth/callback')
          .set('Cookie', browserCookies(started).join('; '))
          .query({ state: new URL(started.body.url).searchParams.get('state'), code: 'test-code' })
          .expect(302);
        const orgRead = readCalls.find((opts) => opts && !opts.baseOnly);
        expect(orgRead).toEqual({ tenantId: 'org-a' });
        if (allowed) {
          expect(result.headers.location).toContain('/oauth/success');
          expect((await scoped(() => storage.list())).workspaces).toHaveLength(1);
        } else {
          expect(result.headers.location).not.toContain('/oauth/success');
          expect((await scoped(() => storage.list())).workspaces).toEqual([]);
        }
      } finally {
        if (savedEnv === undefined) delete process.env.AUDIT_LOG_FAIL_CLOSED;
        else process.env.AUDIT_LOG_FAIL_CLOSED = savedEnv;
      }
    },
  );

  /** Starts a connection as the signed-in administrator's browser does. */
  const connect = async () => {
    const started = await http()
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', refreshCookie)
      .send({})
      .expect(200);
    return {
      flowId: started.body.flowId as string,
      state: new URL(started.body.url).searchParams.get('state')!,
      cookies: browserCookies(started),
    };
  };
  const callback = (state: string, cookies: string[]) =>
    http()
      .get('/api/channels/workspaces/oauth/callback')
      .set('Cookie', cookies.join('; '))
      .query({ state, code: 'test-code' })
      .expect(302);

  it.each(['slack_install', 'oauth_csrf', 'oauth_session'])(
    'refuses a return without its %s cookie and keeps the flow unspent',
    async (missing) => {
      const { state, cookies } = await connect();
      const kept = cookies.filter((cookie) => !cookie.startsWith(missing));
      expect(kept).toHaveLength(cookies.length - 1);
      const refused = await callback(state, kept);
      expect(refused.headers.location).toContain('error=session_required');
      expect(request).not.toHaveBeenCalled();
      const complete = await callback(state, cookies);
      expect(complete.headers.location).toContain('/oauth/success');
    },
  );

  it('refuses a return after sign-out, and accepts a new start after signing in again', async () => {
    const before = await connect();
    await signOut();
    const refused = await callback(before.state, before.cookies);
    expect(refused.headers.location).toContain('error=session_required');
    expect(request).not.toHaveBeenCalled();
    await signIn();
    const after = await connect();
    const complete = await callback(after.state, after.cookies);
    expect(complete.headers.location).toContain('/oauth/success');
  });

  it('stores nothing when the session ends while Slack answers', async () => {
    const { state, cookies } = await connect();
    request.mockImplementationOnce(async () => {
      await signOut();
      return reply();
    });
    const refused = await callback(state, cookies);
    expect(refused.headers.location).toContain('error=session_required');
    expect((await scoped(() => storage.list())).workspaces).toEqual([]);
  });

  it('keeps two connections started in one browser independent', async () => {
    const first = await connect();
    const second = await connect();
    const jar = [...first.cookies, ...second.cookies];
    for (const { state } of [first, second]) {
      const complete = await callback(state, jar);
      expect(complete.headers.location).toContain('/oauth/success');
    }
  });

  /** Signs in with OpenID and returns the cookie naming the new server-side session. */
  const openidSignIn = async () => {
    const response = await http().post('/openid/signin').expect(204);
    return browserCookies(response)[0];
  };
  const openidConnect = async (browser: string) => {
    const started = await http()
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('x-test-strategy', 'openidJwt')
      .set('Cookie', `token_provider=openid; ${browser}`)
      .send({})
      .expect(200);
    return {
      state: new URL(started.body.url).searchParams.get('state')!,
      cookies: browserCookies(started),
    };
  };
  const dropSessions = () => new Promise<void>((resolve) => sessions.clear(() => resolve()));
  const useOpenID = async () => {
    await signOut();
    openid = {
      appUserId: principal.id,
      tenantId: 'org-a',
      openidSubject: 'subject',
      openidIssuer: 'https://issuer.example',
      expiresAt: Date.now() + 600_000,
    };
  };

  it('connects for an OpenID administrator whose server-side session ran out or was renewed', async () => {
    await useOpenID();
    const browser = await openidSignIn();
    await dropSessions();
    const gone = await openidConnect(browser);
    const renewed = await openidSignIn();
    const complete = await callback(gone.state, [...gone.cookies, renewed]);
    expect(complete.headers.location).toContain('/oauth/success');

    const known = await openidConnect(renewed);
    await dropSessions();
    const elsewhere = await callback(known.state, known.cookies);
    expect(elsewhere.headers.location).toContain('/oauth/success');
  });

  it.each(['ends', 'changes person', 'runs out'])(
    'stores nothing when the OpenID sign-in %s while Slack answers',
    async (change) => {
      await useOpenID();
      const browser = await openidSignIn();
      const started = await openidConnect(browser);
      request.mockImplementationOnce(async () => {
        if (change === 'ends') return dropSessions().then(() => reply());
        openid = {
          ...openid,
          ...(change === 'runs out' ? { expiresAt: Date.now() - 1 } : { appUserId: 'another' }),
        };
        await http().post('/openid/signin').set('Cookie', browser).expect(204);
        return reply();
      });
      const refused = await callback(started.state, [...started.cookies, browser]);
      expect(refused.headers.location).toContain('error=session_required');
      expect((await scoped(() => storage.list())).workspaces).toEqual([]);
    },
  );

  it('starts a connection while another tab is renewing the sign-in', async () => {
    await runAsSystem(async () =>
      db.models.Session.updateMany(
        {},
        {
          refreshTokenHash: await hashToken('renewed-refresh-token'),
          previousRefreshTokens: [
            { hash: await hashToken('browser-refresh-token'), rotatedAt: new Date() },
          ],
        },
      ),
    );
    const { state, cookies } = await connect();
    const complete = await callback(state, cookies);
    expect(complete.headers.location).toContain('/oauth/success');
  });

  it.each([
    ['an ended local', refreshCookie],
    ['an unconfirmed OpenID', `token_provider=openid; ${refreshCookie}`],
  ])('does not start a connection for %s session', async (_kind, cookie) => {
    await signOut();
    const refused = await http()
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', cookie)
      .send({})
      .expect(409);
    expect(refused.body.error.code).toBe('reauthenticate');
  });

  it('cancels through the authenticated browser route before a late callback can install', async () => {
    const started = await connect();
    await http()
      .delete(`/workspaces/attempts/${started.flowId}`)
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .expect(204);
    expect(await service.flow(started.state)).toBeNull();
    const late = await callback(started.state, started.cookies);
    expect(late.headers.location).toContain('error=session_required');
    expect(request).not.toHaveBeenCalled();
  });

  it('requires the initiating browser, restores its tenant and rejects callback replay', async () => {
    const started = await http()
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', refreshCookie)
      .send({})
      .expect(200);
    const state = new URL(started.body.url).searchParams.get('state');
    const cookie = browserCookies(started).join('; ');
    const path = '/api/channels/workspaces/oauth/callback';
    const rejected = await http().get(path).query({ state, code: 'test-code' }).expect(302);
    expect(rejected.headers.location).toContain('error=session_required');
    expect(request).not.toHaveBeenCalled();
    const complete = await http()
      .get(path)
      .set('Cookie', cookie)
      .query({ state, code: 'test-code' })
      .expect(302);
    expect(complete.headers.location).toContain('/oauth/success?serverName=Slack');
    expect(new URL(complete.headers.location).origin).toBe('https://client.example');
    expect(new URL(complete.headers.location).pathname).toBe('/librechat/oauth/success');
    expect((await scoped(() => storage.list())).workspaces).toHaveLength(1);
    const replay = await http()
      .get(path)
      .set('Cookie', cookie)
      .query({ state, code: 'test-code' })
      .expect(302);
    expect(replay.headers.location).toContain('error=session_required');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['denied', 'missing-code', 'outage'])(
    'retires a %s callback even with a reusable OAuth session',
    async (outcome) => {
      const started = await http()
        .post('/workspaces/connect')
        .set('x-test-user', 'yes')
        .set('x-test-tenant', 'org-a')
        .set('Cookie', refreshCookie)
        .send({})
        .expect(200);
      const state = new URL(started.body.url).searchParams.get('state');
      const session = browserCookies(started).join('; ');
      if (outcome === 'outage') request.mockRejectedValueOnce(new Error('Provider unavailable'));
      const result = await http()
        .get('/api/channels/workspaces/oauth/callback')
        .set('Cookie', session)
        .query({
          state,
          ...(outcome === 'denied' ? { error: 'access_denied' } : {}),
          ...(outcome === 'outage' ? { code: 'test-code' } : {}),
        })
        .expect(302);
      const destination = new URL(result.headers.location);
      expect(destination.origin).toBe('https://client.example');
      expect(destination.pathname).toBe('/librechat/oauth/error');
      /* A Cancel in Slack is told apart from a connection that failed. */
      expect(destination.searchParams.get('error')).toBe(
        { denied: 'access_denied', 'missing-code': 'slack_slack_refused' }[outcome] ??
          'callback_failed',
      );
      expect(destination.searchParams.get('flow')).toBe(started.body.flowId);
      expect(await service.flow(state!)).toBeNull();
      const calls = request.mock.calls.length;
      const replay = await http()
        .get('/api/channels/workspaces/oauth/callback')
        .set('Cookie', session)
        .query({ state, code: 'replay' })
        .expect(302);
      expect(new URL(replay.headers.location).searchParams.has('flow')).toBe(false);
      expect(request).toHaveBeenCalledTimes(calls);
      expect((await scoped(() => storage.list())).workspaces).toEqual([]);
    },
  );

  it('claims a callback before exchanging its code and does not correlate a duplicate failure', async () => {
    const started = await http()
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', refreshCookie)
      .send({})
      .expect(200);
    const state = new URL(started.body.url).searchParams.get('state');
    const session = browserCookies(started).join('; ');
    let release!: (value: Response) => void;
    let entered!: () => void;
    const exchanging = new Promise<void>((resolve) => {
      entered = resolve;
    });
    request.mockImplementationOnce(() => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const first = http()
      .get('/api/channels/workspaces/oauth/callback')
      .set('Cookie', session)
      .query({ state, code: 'first' })
      .then((response) => response);
    try {
      await exchanging;
      const duplicate = await http()
        .get('/api/channels/workspaces/oauth/callback')
        .set('Cookie', session)
        .query({ state, code: 'duplicate' })
        .expect(302);
      expect(new URL(duplicate.headers.location).searchParams.has('flow')).toBe(false);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      release(reply());
    }
    expect(new URL((await first).headers.location).pathname).toBe('/librechat/oauth/success');
    expect((await scoped(() => storage.list())).workspaces).toHaveLength(1);
  });

  it('does not let a tenant-bound host override the tenant in a valid browser flow', async () => {
    const started = await http()
      .post('/workspaces/connect')
      .set('x-test-user', 'yes')
      .set('x-test-tenant', 'org-a')
      .set('Cookie', refreshCookie)
      .send({})
      .expect(200);
    const state = new URL(started.body.url).searchParams.get('state');
    const cookie = browserCookies(started).join('; ');
    const result = await http()
      .get('/api/channels/workspaces/oauth/callback')
      .set('Cookie', cookie)
      .set('x-test-tenant', 'org-b')
      .query({ state, code: 'test-code' })
      .expect(302);
    expect(result.headers.location).toContain('error=session_required');
    expect(request).not.toHaveBeenCalled();
  });
});
