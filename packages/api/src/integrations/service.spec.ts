import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createConnections,
  createMethods,
  createModels,
  tenantStorage,
  createIntegrationAccounts,
} from '@librechat/data-schemas';
import type { AppConfig, IntegrationAccounts } from '@librechat/data-schemas';
import type { PullRequestOAuthStore } from '~/pulls/oauth';
import type { GitHubIntegration } from './settings';
import { createAccountRemoval, createIntegrationEventTokens } from './events';
import { createPullRequestOAuth, RefreshNeeded } from '~/pulls/oauth';
import { startRedirect } from '~/pulls/__tests__/helpers/redirect';
import { createIntegrationService } from './service';

/** Encryption reads `CREDS_KEY` when data-schemas loads, before any spec code runs. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.CREDS_IV ??= '0123456789abcdef0123456789abcdef';
  return jest.requireActual('@librechat/data-schemas');
});

const redirectUri = 'https://chat.example.com/api/integrations/oauth/callback';
const gh: GitHubIntegration = {
  provider: 'github',
  host: 'github.com',
  client: 'oauth_app',
  clientId: 'client-1',
  clientSecret: 'secret-1',
  features: { pulls: true, events: true, tools: true },
  flowMinutes: 10,
  requestSeconds: 5,
  retentionDays: 180,
  maxAccounts: 5,
  revoke: true,
};
const app: GitHubIntegration = { ...gh, client: 'github_app', clientId: 'app-1' };

let server: MongoMemoryServer;
let methods: PullRequestOAuthStore;
let accounts: IntegrationAccounts;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  methods = {
    ...(createMethods(mongoose) as unknown as PullRequestOAuthStore),
    isAgentTriggerPrincipalActive: async () => true,
  };
  accounts = createIntegrationAccounts(mongoose);
});

beforeEach(async () => {
  await mongoose.models.Token.deleteMany({});
  await mongoose.models.IntegrationAccount.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const inTenant = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId: 'tenant-a' }, fn);
const userId = () => new mongoose.Types.ObjectId().toString();

/** GitHub as the service sees it: codes and tokens map to users; every call is recorded. */
function fakeGitHub(users: Record<string, { id: number; login: string }>) {
  const calls: Array<{ url: string; method: string; body: URLSearchParams | string }> = [];
  let refreshes = 0;
  let refuseRefresh = false;
  const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = url.endsWith('/access_token') ? new URLSearchParams(raw) : raw;
    calls.push({ url, method, body });
    if (url.endsWith('/login/oauth/access_token')) {
      const form = body as URLSearchParams;
      if (form.get('grant_type') === 'refresh_token') {
        refreshes += 1;
        if (refuseRefresh) return Response.json({ error: 'bad_refresh_token' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        return Response.json({
          access_token: `${form.get('refresh_token')}-access-${refreshes}`,
          refresh_token: `refresh-${refreshes}`,
          expires_in: 28_800,
        });
      }
      const login = form.get('code') as string;
      return Response.json(
        form.get('client_id') === 'app-1'
          ? { access_token: `${login}-token`, refresh_token: 'refresh-0', expires_in: 1, scope: '' }
          : { access_token: `${login}-token`, scope: 'admin:repo_hook,admin:org_hook' },
      );
    }
    if (url === 'https://api.github.com/user') {
      const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
      const user = Object.entries(users).find(([login]) => token.startsWith(login))?.[1];
      return user
        ? Response.json(user, { headers: { 'x-oauth-scopes': 'repo' } })
        : new Response(null, { status: 401 });
    }
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });
  const refuse = () => void (refuseRefresh = true);
  return { fetchFn, calls, refreshes: () => refreshes, refuse };
}

const service = (github: ReturnType<typeof fakeGitHub>, now?: () => number) =>
  createIntegrationService({
    accounts,
    store: methods,
    fetchFn: github.fetchFn,
    secret: 'state-secret',
    redirectUri,
    ...(now ? { now } : {}),
  });

async function signIn(
  svc: ReturnType<typeof service>,
  user: string,
  code: string,
  features: Array<'pulls' | 'events' | 'tools'>,
  config = gh,
  accountId?: string,
) {
  const started = await svc.authorizationUrl({ id: user, tenantId: 'tenant-a' }, config, {
    features,
    accountId,
  });
  const url = new URL(started!.url);
  const claims = svc.verifyState(url.searchParams.get('state')!)!;
  return { url, flowId: started!.flowId, account: await svc.complete(claims, code, config) };
}

function pullRequest(github: ReturnType<typeof fakeGitHub>, clientId = 'client-1') {
  const legacy = createPullRequestOAuth({
    store: methods,
    fetchFn: github.fetchFn,
    secret: 'legacy-secret',
    redirectUri: 'https://chat.example.com/api/pull-requests/oauth/callback',
  });
  const config = {
    provider: 'github' as const,
    host: 'github.com',
    clientId,
    clientSecret: 's',
  };
  const legacySignIn = async (user: string, code: string) => {
    const { url } = await legacy.authorizationUrl({ id: user, tenantId: 'tenant-a' }, config);
    const state = legacy.verifyState(new URL(url).searchParams.get('state')!)!;
    await legacy.complete(state, code, config);
  };
  return { legacy, config, legacySignIn };
}

describe('integration service', () => {
  it('asks only for what turned-on features lack and keeps one account per GitHub user', () =>
    inTenant(async () => {
      /** Bug caught: a second consent creating a duplicate account, or dropping a feature. */
      const github = fakeGitHub({ alice: { id: 1, login: 'alice' } });
      const svc = service(github);
      const user = userId();
      const first = await signIn(svc, user, 'alice', ['pulls']);
      expect(first.url.searchParams.has('scope')).toBe(false);
      expect(first.url.searchParams.get('prompt')).toBe('select_account');

      const second = await signIn(svc, user, 'alice', ['events'], gh, first.account.id);
      expect(second.url.searchParams.get('scope')).toBe('admin:repo_hook admin:org_hook');
      expect(second.url.searchParams.get('login')).toBe('alice');

      // A pulls-only popup settles on the same account before the events watcher reads it.
      await signIn(svc, user, 'alice', ['pulls'], gh, first.account.id);
      const [listed] = await svc.list(user, gh);
      expect(listed).toMatchObject({
        id: first.account.id,
        flowId: second.flowId,
        status: 'active',
        features: { pulls: true, events: true, tools: false },
        defaults: { pulls: true, events: true },
        missing: {},
      });
      expect(await svc.token(user, first.account.id, gh)).toMatchObject({ token: 'alice-token' });
      expect(await svc.list(user, { ...gh, clientId: 'other' })).toEqual([
        expect.objectContaining({ status: 'reconnect', reason: 'client_changed' }),
      ]);
    }));

  it('spends a rotating GitHub App refresh token once and marks a refused one expired', () =>
    inTenant(async () => {
      /** Bug caught: two replicas both refreshing, which kills the grant on GitHub. */
      const github = fakeGitHub({ bob: { id: 2, login: 'bob' } });
      const svc = service(github);
      const user = userId();
      const { account } = await signIn(svc, user, 'bob', ['pulls'], app);

      const replica = service(github);
      const reads = await Promise.all([
        svc.token(user, account.id, app),
        replica.token(user, account.id, app),
        svc.token(user, account.id, app),
      ]);
      expect(github.refreshes()).toBe(1);
      const answers = reads.map((r) => (r.ok ? r.token : r.error.code));
      expect(answers).toContain('refresh-0-access-1');
      expect(answers.every((a) => a === 'refresh-0-access-1' || a === 'pending')).toBe(true);
      expect(await replica.token(user, account.id, app)).toMatchObject({
        token: 'refresh-0-access-1',
      });

      // An access-token refusal should trigger rotation without ending the connection.
      await svc.reject(user, account.id, app, 'refresh-0-access-1');
      expect(await replica.token(user, account.id, app)).toMatchObject({
        token: 'refresh-1-access-2',
      });
      expect(await accounts.get(user, account.id)).toMatchObject({ status: 'active' });

      const later = service(github, () => Date.now() + 9 * 60 * 60 * 1000);
      github.refuse();
      expect(await later.token(user, account.id, app)).toEqual({
        ok: false,
        error: { code: 'expired' },
      });
      expect(await accounts.get(user, account.id)).toMatchObject({
        status: 'expired',
        reason: 'invalid_grant',
      });
    }));

  it('links a pull request grant in place and stops serving it once that flow signs in as someone else', () =>
    inTenant(async () => {
      /** Bug caught: a backfilled account answering with another GitHub user's token. */
      const github = fakeGitHub({
        carol: { id: 3, login: 'carol' },
        dave: { id: 4, login: 'dave' },
      });
      const { legacy, config, legacySignIn } = pullRequest(github);
      const svc = service(github);
      const user = userId();
      await legacySignIn(user, 'carol');

      const [linked] = await svc.list(user, gh);
      expect(linked).toMatchObject({
        linked: true,
        account: { id: '3', login: 'carol' },
        client: 'oauth_app',
        scopes: ['repo'],
        features: { pulls: true },
        defaults: { pulls: true },
        status: 'active',
      });
      expect(await svc.token(user, linked.id, gh)).toMatchObject({ token: 'carol-token' });
      expect(await legacy.token(user, config)).toBe('carol-token');

      await legacySignIn(user, 'dave');
      const after = await svc.list(user, gh);
      expect(after.find((a) => a.id === linked.id)).toMatchObject({ status: 'reconnect' });
      expect(after.find((a) => a.account.id === '4')).toMatchObject({ status: 'active' });
      expect(await svc.token(user, linked.id, gh)).toEqual({
        ok: false,
        error: { code: 'reconnect' },
      });

      /** Disconnecting the stale account leaves Dave's grant to the pull request flow. */
      expect(await svc.disconnect(user, linked.id, gh)).toEqual({ revoked: false });
      expect(await legacy.token(user, config)).toBe('dave-token');
    }));

  it('keeps new consent when a legacy profile lookup finishes after sign-in', () =>
    inTenant(async () => {
      const profile = { id: 7, login: 'alex' };
      const github = fakeGitHub({ old: profile, fresh: profile });
      const user = userId();
      await pullRequest(github).legacySignIn(user, 'old');
      const svc = service(github);
      github.fetchFn.mockImplementationOnce(async () => {
        await signIn(svc, user, 'fresh', ['events']);
        return Response.json(profile);
      });

      await svc.list(user, gh);

      const [account] = await accounts.list(user);
      expect(account.features.events).toBe(true);
      expect(await svc.token(user, account.id, gh)).toMatchObject({ token: 'fresh-token' });
    }));

  it('removes a grant written after disconnect has already removed the account', () =>
    inTenant(async () => {
      const svc = service(fakeGitHub({ alex: { id: 7, login: 'alex' } }));
      const user = userId();
      const { account } = await signIn(svc, user, 'alex', ['pulls']);
      const tokens = mongoose.models.Token.collection;
      const save = tokens.findOneAndUpdate.bind(tokens);
      const pending = jest
        .spyOn(tokens, 'findOneAndUpdate')
        .mockImplementationOnce(async (...args) => {
          await svc.disconnect(user, account.id, gh);
          return save(...args);
        });
      try {
        await expect(signIn(svc, user, 'alex', ['events'], gh, account.id)).rejects.toThrow();
        expect(await accounts.get(user, account.id)).toBeNull();
        expect(
          await tokens.countDocuments({
            userId: new mongoose.Types.ObjectId(user),
            type: 'integration_oauth',
          }),
        ).toBe(0);
      } finally {
        pending.mockRestore();
      }
    }));

  it('keeps the account when GitHub answers a refresh with a redirect', () =>
    inTenant(async () => {
      let clock = Date.now();
      const github = fakeGitHub({ alice: { id: 1, login: 'alice' } });
      const svc = service(github, () => clock);
      const user = userId();
      const { account } = await signIn(svc, user, 'alice', ['pulls'], app);
      clock += 60_000;
      const redirect = await startRedirect();
      try {
        github.fetchFn.mockImplementationOnce(redirect.fetchFn);
        await expect(svc.token(user, account.id, app)).rejects.toThrow();
        expect(redirect.paths).toEqual(['/login/oauth/access_token']);
        expect(await svc.token(user, account.id, app)).toMatchObject({
          token: 'refresh-0-access-1',
        });
      } finally {
        await redirect.close();
      }
    }));

  it('does not follow a redirect when it revokes a grant', () =>
    inTenant(async () => {
      const github = fakeGitHub({ alice: { id: 1, login: 'alice' } });
      const svc = service(github);
      const user = userId();
      const { account } = await signIn(svc, user, 'alice', ['pulls']);
      const redirect = await startRedirect();
      try {
        github.fetchFn.mockImplementationOnce(redirect.fetchFn);
        expect(await svc.disconnect(user, account.id, gh)).toEqual({ revoked: false });
        expect(redirect.paths).toEqual(['/applications/client-1/grant']);
      } finally {
        await redirect.close();
      }
    }));

  it('keeps follow previews read-only while only cleanup can renew a disconnecting account', () =>
    inTenant(async () => {
      let clock = Date.now();
      const github = fakeGitHub({ alex: { id: 501, login: 'alex' } });
      const svc = service(github, () => clock);
      const user = userId();
      const { account } = await signIn(svc, user, 'alex', ['events', 'pulls'], app);
      const connection = await createConnections(mongoose).token({
        account: { id: '501', name: 'alex' },
        createdBy: user,
        integration: account.id,
        secret: 'demo-webhook-secret',
      });
      const events = createIntegrationEventTokens({
        service: svc,
        getAppConfig: async () =>
          ({
            integrations: {
              github: { app: { clientId: '${GH_ID}', clientSecret: '${GH_SECRET}' } },
            },
          }) as AppConfig,
        env: { GH_ID: app.clientId, GH_SECRET: app.clientSecret },
      });
      clock += 60_000;
      const original = await accounts.readToken(user, account.id);
      await expect(events.forConnection(connection, app.host, true)).rejects.toBeInstanceOf(
        RefreshNeeded,
      );
      await accounts.beginRemoval(user, account.id);
      expect(await events.forConnection(connection, app.host, true)).toBeNull();
      expect(await svc.tokenFor(user, 'pulls', app, true)).toMatchObject({
        ok: false,
        error: { code: 'not_connected' },
      });
      // A pulls-only reconsent can leave hooks from when events were enabled.
      await accounts.update(user, account.id, { features: { events: false } });
      const withdrawn = { ...connection, removing: true };
      expect(await events.forConnection(withdrawn, app.host, true)).toBeNull();
      expect(await accounts.readToken(user, account.id)).toEqual(original);
      expect(await events.forConnection(withdrawn, app.host)).toBe('refresh-0-access-1');
    }));

  it('recovers a pending disconnect after restart and records a failed sweep without retaining a token', () =>
    inTenant(async () => {
      const github = fakeGitHub({ max: { id: 501, login: 'max' } });
      const svc = service(github);
      const user = userId();
      const { account } = await signIn(svc, user, 'max', ['events']);
      const deps = {
        accounts,
        service: svc,
        connections: createConnections(mongoose),
        getAppConfig: async () =>
          ({
            endpoints: { agents: { events: { github: { requestTimeoutSeconds: 1 } } } },
            integrations: {
              github: { oauthApp: { clientId: '${GH_ID}', clientSecret: '${GH_SECRET}' } },
            },
          }) as AppConfig,
        env: { GH_ID: gh.clientId, GH_SECRET: gh.clientSecret },
        forget: async () => undefined,
        sweep: async () => {
          throw new Error('GitHub unavailable');
        },
      };
      await accounts.beginRemoval(user, account.id);
      expect(await svc.token(user, account.id, gh)).toMatchObject({ ok: false });
      await Promise.all([
        createAccountRemoval(deps).recover(5),
        createAccountRemoval(deps).recover(5),
      ]);
      expect(await accounts.get(user, account.id)).toBeNull();
      const firstNotice = await svc.noticeId(user);
      expect(firstNotice).toBeTruthy();
      await accounts.notice(user, new Date(Date.now() + 60_000));
      const newerNotice = await svc.noticeId(user);
      expect(newerNotice).not.toBe(firstNotice);
      expect(await svc.clearNotice(user, firstNotice!)).toBe(newerNotice);
      expect(await svc.clearNotice(user, newerNotice!)).toBeNull();
      expect(await accounts.hasNotice(user)).toBe(false);
      expect(await mongoose.models.Token.exists({ userId: user })).toBeNull();
    }));

  it('keeps the grant for recovery when disconnect cannot read it', () =>
    inTenant(async () => {
      const github = fakeGitHub({ max: { id: 501, login: 'max' } });
      const svc = service(github);
      const user = userId();
      const { account } = await signIn(svc, user, 'max', ['events']);
      const until = new Date(Date.now() + 60_000);
      await accounts.beginRemoval(user, account.id);
      await accounts.claimRemoval(user, account.id, until);
      await svc.prepareRemoval(user, account.id, gh, until);
      const cleanup = { hooksRemoved: true, erasing: false };
      const outage = jest.spyOn(accounts, 'readToken').mockRejectedValue(new Error('offline'));
      try {
        await expect(svc.disconnect(user, account.id, gh, cleanup)).rejects.toThrow('offline');
      } finally {
        outage.mockRestore();
      }
      expect(await accounts.get(user, account.id)).toMatchObject({ disconnecting: true });
      expect(await accounts.readToken(user, account.id)).not.toBeNull();
      expect(await service(github).disconnect(user, account.id, gh, cleanup)).toEqual({
        revoked: true,
      });
      expect(await accounts.readToken(user, account.id)).toBeNull();
    }));

  it('finishes with a warning if a second worker also cannot decode the stored grant', () =>
    inTenant(async () => {
      const github = fakeGitHub({ max: { id: 501, login: 'max' } });
      const user = userId();
      const svc = service(github);
      const { account } = await signIn(svc, user, 'max', ['events']);
      const until = new Date(Date.now() - 1);
      await accounts.beginRemoval(user, account.id);
      await accounts.claimRemoval(user, account.id, until);
      await svc.prepareRemoval(user, account.id, gh, until);
      await mongoose.models.Token.updateOne(
        { userId: user, type: 'integration_oauth' },
        { $set: { token: 'damaged' } },
      );
      const cleanup = { hooksRemoved: true, erasing: false };
      await expect(svc.disconnect(user, account.id, gh, cleanup)).rejects.toThrow();
      expect(await accounts.claimRemoval(user, account.id, new Date(Date.now() + 60_000))).toBe(
        'ready',
      );
      await service(github).disconnect(user, account.id, gh, cleanup);
      expect(await accounts.get(user, account.id)).toBeNull();
      expect(await accounts.hasNotice(user)).toBe(true);
    }));

  it('erases only the departing user token when another person shares a GitHub identity', () =>
    inTenant(async () => {
      const github = fakeGitHub({ sam: { id: 502, login: 'sam' } });
      const svc = service(github);
      const user = userId();
      const peer = userId();
      const { account } = await signIn(svc, user, 'sam', ['events']);
      const other = await signIn(svc, peer, 'sam', ['events']);
      const removal = createAccountRemoval({
        accounts,
        service: svc,
        connections: createConnections(mongoose),
        getAppConfig: async () =>
          ({
            integrations: {
              github: { oauthApp: { clientId: '${GH_ID}', clientSecret: '${GH_SECRET}' } },
            },
          }) as AppConfig,
        env: { GH_ID: gh.clientId, GH_SECRET: gh.clientSecret },
        forget: async () => undefined,
        sweep: async () => {
          expect(await accounts.readToken(user, account.id)).not.toBeNull();
          return 1;
        },
      });
      await removal.erase(user);
      expect(github.calls.find((c) => c.method === 'DELETE')?.url).toBe(
        'https://api.github.com/applications/client-1/token',
      );
      expect(await accounts.readToken(user, account.id)).toBeNull();
      expect(await svc.token(peer, other.account.id, gh)).toMatchObject({ ok: true });
    }));

  it('does not re-link an older pull request sign-in after the new account is removed', () =>
    inTenant(async () => {
      const profile = { id: 8, login: 'alex' };
      const github = fakeGitHub({ old: profile, fresh: profile });
      const user = userId();
      await pullRequest(github).legacySignIn(user, 'old');
      const svc = service(github);
      const [linked] = await svc.list(user, gh);
      const { account } = await signIn(svc, user, 'fresh', ['events'], gh, linked.id);
      await svc.disconnect(user, account.id, { ...gh, revoke: false });
      expect(await service(github).list(user, gh)).toEqual([]);
    }));

  it('still disconnects with the integration off, leaving an unidentified older sign-in', () =>
    inTenant(async () => {
      const profile = { id: 8, login: 'alex' };
      const github = fakeGitHub({ old: profile, fresh: profile });
      const user = userId();
      const svc = service(github);
      await pullRequest(github).legacySignIn(user, 'old');
      const { account } = await signIn(svc, user, 'fresh', ['events']);
      const until = new Date(Date.now() + 60_000);
      await accounts.beginRemoval(user, account.id);
      await accounts.claimRemoval(user, account.id, until);
      expect(await svc.prepareRemoval(user, account.id, null, until)).toBe(true);
      await svc.disconnect(user, account.id, null);
      expect(await accounts.readToken(user, account.id)).toBeNull();
      expect(await mongoose.models.Token.exists({ userId: user, type: 'pr_oauth' })).not.toBeNull();
    }));

  it('leaves both sign-ins connected if GitHub cannot identify the older one before removal', () =>
    inTenant(async () => {
      const profile = { id: 8, login: 'alex' };
      const github = fakeGitHub({ old: profile, fresh: profile });
      const user = userId();
      const svc = service(github);
      await pullRequest(github).legacySignIn(user, 'old');
      const { account } = await signIn(svc, user, 'fresh', ['events']);
      const until = new Date(Date.now() + 60_000);
      await accounts.beginRemoval(user, account.id);
      await accounts.claimRemoval(user, account.id, until);
      github.fetchFn.mockImplementationOnce(async () => new Response(null, { status: 503 }));
      expect(await svc.prepareRemoval(user, account.id, gh, until)).toBe(false);
      expect(await service(github).list(user, gh)).toMatchObject([
        { id: account.id, status: 'active', disconnectFailed: true },
      ]);
      expect(await svc.token(user, account.id, gh)).toMatchObject({ token: 'fresh-token' });
      expect(await mongoose.models.Token.exists({ userId: user, type: 'pr_oauth' })).not.toBeNull();
    }));

  it('can disconnect a second account when the first sign-in cannot be checked again', () =>
    inTenant(async () => {
      const github = fakeGitHub({ first: { id: 8, login: 'alex' }, next: { id: 9, login: 'sam' } });
      const user = userId();
      const svc = service(github);
      await pullRequest(github).legacySignIn(user, 'first');
      const [first] = await svc.list(user, gh);
      const { account } = await signIn(svc, user, 'next', ['events']);
      const until = new Date(Date.now() + 60_000);
      await accounts.beginRemoval(user, account.id);
      await accounts.claimRemoval(user, account.id, until);
      github.fetchFn.mockImplementation(async () => new Response(null, { status: 401 }));
      expect(await svc.prepareRemoval(user, account.id, gh, until)).toBe(true);
      await svc.disconnect(user, account.id, gh, { hooksRemoved: true, erasing: false });
      expect(await service(github).list(user, gh)).toMatchObject([{ id: first.id, linked: true }]);
    }));

  it('identifies an unlinked expired sign-in with its renewed GitHub App grant', () =>
    inTenant(async () => {
      const profile = { id: 8, login: 'alex' };
      const github = fakeGitHub({ old: profile, fresh: profile, refresh: profile });
      const user = userId();
      await pullRequest(github, app.clientId).legacySignIn(user, 'old');
      const svc = service(github, () => Date.now() + 10_000);
      const { account } = await signIn(svc, user, 'fresh', ['events'], app);
      const until = new Date(Date.now() + 60_000);
      await accounts.beginRemoval(user, account.id);
      await accounts.claimRemoval(user, account.id, until);
      expect(await svc.prepareRemoval(user, account.id, app, until)).toBe(true);
      await svc.disconnect(user, account.id, app, { hooksRemoved: true, erasing: false });
      expect(await service(github).list(user, app)).toEqual([]);
    }));

  it('preserves a pull request sign-in completed after removal started', () =>
    inTenant(async () => {
      const profile = { id: 8, login: 'alex' };
      const github = fakeGitHub({ first: profile, second: profile });
      const svc = service(github);
      const user = userId();
      const { account } = await signIn(svc, user, 'first', ['events']);
      const until = new Date(Date.now() + 60_000);
      await accounts.beginRemoval(user, account.id);
      await accounts.claimRemoval(user, account.id, until);
      expect(await svc.prepareRemoval(user, account.id, gh, until)).toBe(true);
      await pullRequest(github).legacySignIn(user, 'second');
      expect(await svc.list(user, gh)).toMatchObject([{ disconnecting: true }]);
      await svc.disconnect(user, account.id, gh, { hooksRemoved: true, erasing: false });
      expect(await svc.list(user, gh)).toMatchObject([{ linked: true, status: 'active' }]);
      expect(github.calls.find((c) => c.method === 'DELETE')?.url).toBe(
        'https://api.github.com/applications/client-1/token',
      );
    }));

  it('revokes an older linked grant that predates the generation field', () =>
    inTenant(async () => {
      const github = fakeGitHub({ alex: { id: 8, login: 'alex' } });
      const user = userId();
      const svc = service(github);
      await pullRequest(github).legacySignIn(user, 'alex');
      const [linked] = await svc.list(user, gh);
      await mongoose.models.IntegrationAccount.updateOne(
        { id: linked.id },
        { $unset: { 'credential.generation': 1 } },
      );
      await svc.disconnect(user, linked.id, gh, { hooksRemoved: true, erasing: false });
      expect(github.calls.find((c) => c.method === 'DELETE')?.url).toBe(
        'https://api.github.com/applications/client-1/grant',
      );
      expect(await accounts.hasNotice(user)).toBe(false);
    }));

  it('protects a new pull request sign-in even when the same scope still links to another identity', () =>
    inTenant(async () => {
      const github = fakeGitHub({ alex: { id: 8, login: 'alex' }, sam: { id: 9, login: 'sam' } });
      const { legacySignIn } = pullRequest(github);
      const peer = userId();
      const svc = service(github);
      await legacySignIn(peer, 'sam');
      await svc.list(peer, gh);
      const user = userId();
      const { account } = await signIn(svc, user, 'alex', ['events']);
      expect(await accounts.shared(account)).toBe(false);
      await legacySignIn(peer, 'alex');
      await svc.disconnect(user, account.id, gh);
      expect(github.calls.find((c) => c.method === 'DELETE')?.url).toBe(
        'https://api.github.com/applications/client-1/token',
      );
    }));

  it('revokes at GitHub on disconnect, removes the token, and hands the default over', () =>
    inTenant(async () => {
      /** Bug caught: a disconnect that leaves the grant alive on GitHub or no default behind. */
      const github = fakeGitHub({ erin: { id: 5, login: 'erin' }, finn: { id: 6, login: 'finn' } });
      const svc = service(github);
      const user = userId();
      const erin = (await signIn(svc, user, 'erin', ['pulls'])).account;
      const finn = (await signIn(svc, user, 'finn', ['pulls'])).account;

      expect(await svc.disconnect(user, erin.id, gh)).toEqual({ revoked: true });
      const revoke = github.calls.find((c) => c.method === 'DELETE');
      expect(revoke?.url).toBe('https://api.github.com/applications/client-1/grant');
      expect(JSON.parse(revoke?.body as string)).toEqual({ access_token: 'erin-token' });
      expect(await accounts.readToken(user, erin.id)).toBeNull();
      expect(await accounts.get(user, finn.id)).toMatchObject({ defaults: { pulls: true } });
      expect(await svc.disconnect(user, erin.id, gh)).toBeNull();
    }));

  it('revokes only the token for a cross-tenant active peer, and the grant once expired', async () => {
    const github = fakeGitHub({ sam: { id: 502, login: 'sam' } });
    const svc = service(github);
    const [user, peer] = [userId(), userId()];
    const { account } = await inTenant(() => signIn(svc, user, 'sam', ['pulls']));
    const other = await tenantStorage.run({ tenantId: 'tenant-b' }, async () => {
      const started = await svc.authorizationUrl({ id: peer, tenantId: 'tenant-b' }, gh, {
        features: ['pulls'],
      });
      return svc.complete(
        svc.verifyState(new URL(started!.url).searchParams.get('state')!)!,
        'sam',
        gh,
      );
    });
    expect(await inTenant(() => accounts.shared(account))).toBe(true);
    await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
      accounts.update(peer, other.id, { status: 'expired', reason: 'invalid_grant' }),
    );
    expect(await inTenant(() => svc.disconnect(user, account.id, gh))).toEqual({ revoked: true });
    expect(github.calls.find((c) => c.method === 'DELETE')?.url).toBe(
      'https://api.github.com/applications/client-1/grant',
    );
  });

  it('reports a mismatch when reconnecting while signed in to GitHub as someone else', () =>
    inTenant(async () => {
      const github = fakeGitHub({
        octo: { id: 101, login: 'octo-dev' },
        mona: { id: 102, login: 'mona-lisa' },
      });
      const svc = service(github);
      const user = userId();
      const { account } = await signIn(svc, user, 'octo', ['pulls']);
      await expect(signIn(svc, user, 'mona', ['pulls'], gh, account.id)).rejects.toMatchObject({
        code: 'account_mismatch',
        accountId: account.id,
      });
      expect(github.calls.find((c) => c.method === 'DELETE')?.url).toBe(
        'https://api.github.com/applications/client-1/token',
      );
      expect((await accounts.list(user)).map((a) => a.account.login)).toEqual(['octo-dev']);
    }));

  it('keeps a refreshable GitHub App peer active when its access token has expired', () =>
    inTenant(async () => {
      let time = Date.now();
      const github = fakeGitHub({ sam: { id: 503, login: 'sam' } });
      const svc = service(github, () => time);
      const [user, peer] = [userId(), userId()];
      const { account } = await signIn(svc, user, 'sam', ['pulls'], app);
      const { account: other } = await signIn(svc, peer, 'sam', ['pulls'], app);
      time += 60_000;
      expect(await svc.disconnect(user, account.id, app)).toEqual({ revoked: true });
      expect(github.calls.find((c) => c.method === 'DELETE')?.url).toBe(
        'https://api.github.com/applications/app-1/token',
      );
      expect(await svc.token(peer, other.id, app)).toMatchObject({ ok: true });
    }));
});
