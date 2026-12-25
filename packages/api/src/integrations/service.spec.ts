import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMethods,
  createModels,
  tenantStorage,
  createIntegrationAccounts,
} from '@librechat/data-schemas';
import type { IntegrationAccounts } from '@librechat/data-schemas';
import type { PullRequestOAuthStore } from '~/pulls/oauth';
import type { GitHubIntegration } from './settings';
import { startRedirect } from '~/pulls/__tests__/helpers/redirect';
import { createPullRequestOAuth } from '~/pulls/oauth';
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

function pullRequest(github: ReturnType<typeof fakeGitHub>) {
  const legacy = createPullRequestOAuth({
    store: methods,
    fetchFn: github.fetchFn,
    secret: 'legacy-secret',
    redirectUri: 'https://chat.example.com/api/pull-requests/oauth/callback',
  });
  const config = {
    provider: 'github' as const,
    host: 'github.com',
    clientId: 'client-1',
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
});
