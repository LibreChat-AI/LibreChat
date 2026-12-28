import express from 'express';
import { createServer } from 'node:http';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Keyv } from 'keyv';
import type { OAuthTestServer } from '~/mcp/__tests__/helpers/oauthTestServer';
import type { MCPOAuthTokens } from '~/mcp/oauth/types';
import type { RunTicketClaims } from './ticket';
import type { RunSecrets } from './context';
import type * as t from '~/mcp/types';
import {
  MockKeyv,
  InMemoryTokenStore,
  createOAuthMCPServer,
} from '~/mcp/__tests__/helpers/oauthTestServer';
import { inPublicRun } from '~/agents/__tests__/helpers/publicRun';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { getMCPServerGeneration } from '~/mcp/oauth/cleanup';
import { OwnAccessRefusedError } from '~/agents/ownAccess';
import { digestToken, mintRunTicket } from './ticket';
import { FlowStateManager } from '~/flow/manager';
import { loadCurrentUserVars } from '~/mcp/auth';
import { createRunQueueRouter } from './queue';
import { MCPTokenStorage } from '~/mcp/oauth';
import { MCPManager } from '~/mcp/MCPManager';
import { createRunSecrets } from './secret';
import { createRunAsker } from './question';
import { getPluginAuthMap } from '../auth';
import { openServer } from '~/mcp/sealed';
import { withRunTicket } from './context';
import { markSecret } from '~/mcp/mark';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: async (value: string) => `sealed:${value}`,
  decryptV2: async (value: string) => value.replace(/^sealed:/, ''),
  decryptV3: async (value: string) => value.replace(/^v3:/, ''),
}));

jest.mock('~/auth', () => ({
  ...jest.requireActual('~/auth'),
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

const token = 'service-token-'.repeat(4);
const signing = 'web-only-secret';
const CLIENT = 'client-1';
const NAME = 'notes';
const account = { id: 'user-1', role: 'USER' } as IUser;
const findUser = jest.fn<Promise<IUser>, []>();
const claims: RunTicketClaims = {
  runId: 'run-1',
  userId: 'user-1',
  turn: true,
  signIn: { kind: 'apiKey' },
};

const store = new InMemoryTokenStore();
const findPluginAuthsByKeys = jest.fn();
const resolveServers = jest.fn<Promise<Record<string, t.ParsedServerConfig>>, [string, IUser]>();
const recover = jest.fn();
const resolveAllowlists = jest.fn(async (_who: { userId: string; role?: string }) => ({
  useSSRFProtection: false,
  allowedDomains: [new URL(mcp.url).origin],
  allowedAddresses: [new URL(mcp.url).host],
}));
const changing = jest.fn();
const ended = new Map<string, number>();
let flows: FlowStateManager<MCPOAuthTokens | null>;
let secrets: RunSecrets;
let http: Server;
let mcp: OAuthTestServer;
let config: t.ParsedServerConfig;

beforeAll(async () => {
  const manager = new MCPManager();
  const target = { url: '', token };
  const settings = {
    tokens: [token],
    host: target,
    web: target,
    queueTimeoutMs: 5000,
    tokenTimeoutMs: 5000,
    ticketGraceMs: 0,
    programPingMs: 15000,
    programIdleMs: 45000,
    chargeAwayMs: 1000,
    chargeFailedMs: 1000,
  };
  const app = express();
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      settings: () => settings,
      service: { enqueue: jest.fn(), expediteCompletionWakeups: jest.fn() },
      signingSecret: () => signing,
      tickets: {
        read: async (id) => ended.get(id),
        end: jest.fn(),
        follow: jest.fn(),
        claimRenewal: jest.fn(),
      },
      signIn: {
        resolveServers,
        issue: jest.fn(),
        exchange: jest.fn(),
        limited: jest.fn(),
        readPerson: jest.fn(),
        getConfig: jest.fn(),
        isTrusted: jest.fn(),
        env: { GRAPH_API_SCOPES: undefined },
        db: {
          findUser,
          isAgentTriggerPrincipalActive: jest.fn(async () => true),
        },
        jobs: { getGenerationSettlementState: jest.fn() },
        responses: { readState: jest.fn() },
      },
      servers: {
        recover,
        resolveAllowlists,
        getFlows: () => flows,
        getManager: () => manager,
        getGraphToken: jest.fn(),
        onCredentialsChanging: changing,
        db: {
          findPluginAuthsByKeys,
          findToken: store.findToken,
          createToken: store.createToken,
          updateToken: store.updateToken,
          deleteTokens: store.deleteTokens,
          replaceTokenIfCurrent: jest.fn(),
        },
      },
    }),
  );
  http = createServer(app);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  target.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  secrets = createRunSecrets(createRunAsker(settings));
});

afterAll(() => new Promise((resolve) => http.close(resolve)));

beforeEach(async () => {
  ended.clear();
  findUser.mockReset().mockResolvedValue(account);
  changing.mockReset().mockResolvedValue(async () => 'published-1');
  recover.mockReset();
  findPluginAuthsByKeys.mockReset().mockResolvedValue([]);
  flows = new FlowStateManager(new MockKeyv() as unknown as Keyv, { ttl: 30_000, ci: true });
  mcp = await createOAuthMCPServer({ issueRefreshTokens: true });
  config = { type: 'streamable-http', url: mcp.url, requiresOAuth: true };
  resolveServers.mockReset().mockImplementation(async () => ({ [NAME]: config }));
});

afterEach(async () => {
  await mcp.close();
  await store.deleteTokens({ userId: 'user-1' });
});

const run = <T>(work: () => Promise<T>, of = claims) =>
  withRunTicket(mintRunTicket(of, signing).ticket, work, { secrets });

/** Signs the person in, as the callback in the web process does. */
async function signIn({ expired = false } = {}) {
  const redirect = 'http://localhost';
  const address = new URL('authorize', mcp.url);
  address.search = String(new URLSearchParams({ client_id: CLIENT, redirect_uri: redirect }));
  const back = await fetch(address, { redirect: 'manual' });
  const code = new URL(back.headers.get('location') ?? '').searchParams.get('code') ?? '';
  const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENT, code });
  const answer: MCPOAuthTokens = await (
    await fetch(new URL('token', mcp.url), { method: 'POST', body })
  ).json();
  const issuer = mcp.url.replace(/\/$/, '');
  const clientInfo = { client_id: CLIENT, token_endpoint_auth_method: 'none' };
  const now = Date.now();
  return MCPTokenStorage.storeTokens({
    userId: 'user-1',
    serverName: NAME,
    findToken: store.findToken,
    createToken: store.createToken,
    updateToken: store.updateToken,
    tokens: { ...answer, obtained_at: now, expires_at: expired ? now - 1000 : now + 3_600_000 },
    clientInfo,
    metadata: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      server_url: mcp.url,
      client_source: 'dynamic',
      resource: mcp.resourceUrl,
    },
  });
}

/** The run process has no way to read a stored token. */
const unreachable = async () => {
  throw new Error('the run process read a stored token');
};
const inRun = (): t.OAuthConnectionOptions => ({
  useOAuth: true,
  user: account,
  flowManager: flows,
  tokenMethods: {
    findToken: unreachable,
    createToken: unreachable,
    updateToken: unreachable,
    deleteTokens: unreachable,
    replaceTokenIfCurrent: unreachable,
  },
});

async function connect(extra: Partial<t.OAuthConnectionOptions> = {}) {
  const connection = await MCPConnectionFactory.create(
    { serverName: NAME, serverConfig: config },
    { ...inRun(), ...extra },
  );
  const tools = await connection.fetchTools();
  await connection.disconnect();
  return tools.map(({ name }) => name);
}
const renewals = () => mcp.tokenRequests.filter(({ grantType }) => grantType === 'refresh_token');

describe('a person signed in at a server', () => {
  it('is served with the stored token, and no refresh token is sent along', async () => {
    const stored = await signIn();
    await expect(run(() => connect())).resolves.toContain('echo');
    const question = { server: NAME, generation: getMCPServerGeneration(config) };
    const tokens = await run(() => secrets.servers.tokens(question));
    expect(tokens).toMatchObject({ access_token: stored.access_token });
    expect(tokens).not.toHaveProperty('refresh_token');
    expect(renewals()).toHaveLength(0);
  });

  it('has no token asked for by a run that may not use the sign-in', async () => {
    await signIn();
    const tokens = jest.fn(secrets.servers.tokens);
    const lent = { secrets: { ...secrets, servers: { ...secrets.servers, tokens } } };
    const { ticket } = mintRunTicket(claims, signing);
    const discover = () =>
      MCPConnectionFactory.discoverTools({ serverName: NAME, serverConfig: config }, inRun());

    await expect(inPublicRun(() => withRunTicket(ticket, discover, lent))).rejects.toThrow(
      OwnAccessRefusedError,
    );
    expect(tokens).not.toHaveBeenCalled();
  });

  it('has the token renewed once for two runs that need it at the same time', async () => {
    await signIn({ expired: true });
    const served = await Promise.all([
      run(() => connect()),
      run(() => connect(), { ...claims, runId: 'run-2' }),
    ]);
    expect(served.every((tools) => tools.includes('echo'))).toBe(true);
    expect(renewals()).toHaveLength(1);
    expect(changing).toHaveBeenCalled();
  });

  it('has it noted by the web process when the server refuses the stored token', async () => {
    const stored = await signIn();
    mcp.issuedTokens.clear();
    const server = { serverName: NAME, serverConfig: config };
    const found = await run(() => MCPConnectionFactory.discoverTools(server, inRun()));
    expect(found).toMatchObject({ tools: null, oauthRequired: true });
    const client = await store.findToken({ userId: 'user-1', type: 'mcp_oauth_client' });
    const { metadata } = client as unknown as { metadata: Map<string, unknown> };
    expect(new Map(Object.entries(metadata)).get('rejected_credential_set_id')).toBe(
      stored.credential_set_id,
    );
  });

  it('is offered the page to sign in when nothing is stored', async () => {
    const oauthStart = jest.fn(async () => undefined);
    await expect(run(() => connect({ oauthStart, returnOnOAuth: true }))).rejects.toThrow();
    expect(oauthStart).toHaveBeenCalledTimes(1);
    const [address] = oauthStart.mock.calls[0] as unknown as [string];
    expect(address).toContain(`${mcp.url.replace(/\/$/, '')}/authorize`);
  });

  it('is not asked to sign in when the web process gives no answer', async () => {
    await signIn();
    resolveServers.mockRejectedValue(new Error('mongodb://name:password@db'));
    const oauthStart = jest.fn(async () => undefined);
    const failure = await run(() => connect({ oauthStart })).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).not.toContain('password');
    expect(oauthStart).not.toHaveBeenCalled();
  });
});

describe('a server whose sign-in is made from the token an API caller sent', () => {
  const caller = { access_token: 'sent-by-the-caller', expires_at: Date.now() / 1000 + 3600 };
  const person = { ...account, provider: 'openid', openidId: 'sub-1', email: 'ada@example.com' };
  const sent = { ...claims, turn: undefined };
  const opened = () => jest.spyOn(MCPConnectionFactory, 'openStoredSignIn').mockClear();

  beforeEach(() => {
    findUser.mockResolvedValue(person as IUser);
    config = {
      ...config,
      oauth_headers: {
        'X-Person': '{{LIBRECHAT_OPENID_USER_EMAIL}}',
        'X-Token': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
      },
    };
  });
  const user = { ...person, federatedTokens: caller } as IUser;

  it('is renewed with that token and what it says of the person', async () => {
    await signIn({ expired: true });
    const open = opened();
    const signedIn = { kind: 'caller' as const, digest: digestToken(caller.access_token) };
    const served = await run(() => connect({ user }), { ...sent, signIn: signedIn });
    expect(served).toContain('echo');
    expect(renewals()).toHaveLength(1);
    expect(open.mock.calls[0][0].serverConfig).toMatchObject({
      oauth_headers: { 'X-Person': person.email, 'X-Token': caller.access_token },
    });
  });

  it('is sent nothing for a token that the ticket was not made for', async () => {
    await signIn({ expired: true });
    const open = opened();
    const signedIn = { kind: 'caller' as const, digest: digestToken('another') };
    await expect(run(() => connect({ user }), { ...sent, signIn: signedIn })).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    expect(renewals()).toHaveLength(0);
  });

  it('is not sent along for a server that does not need it', async () => {
    config = { type: 'streamable-http', url: mcp.url, requiresOAuth: true };
    await signIn();
    const tokens = jest.fn(secrets.servers.tokens);
    const lent = { secrets: { ...secrets, servers: { ...secrets.servers, tokens } } };
    const { ticket } = mintRunTicket(claims, signing);
    await expect(withRunTicket(ticket, () => connect({ user }), lent)).resolves.toContain('echo');
    expect(tokens.mock.calls[0][0]).not.toHaveProperty('caller');
  });
});

describe('what a run may ask for', () => {
  const ask = () => secrets.servers.tokens({ server: NAME, generation: 'other' });

  it('is a server the user has, and the same one that this process knows', async () => {
    await expect(run(ask)).rejects.toMatchObject({ code: 'server_changed' });
    resolveServers.mockResolvedValue({});
    await expect(run(ask)).rejects.toMatchObject({ code: 'server_not_allowed' });
    expect(resolveServers).toHaveBeenLastCalledWith('user-1', expect.objectContaining(account));
  });

  it('ends with the run, and is nothing for a ticket of someone else', async () => {
    const { ticket, ticketId } = mintRunTicket(claims, signing);
    ended.set(ticketId, Date.now() - 1);
    await expect(withRunTicket(ticket, ask)).rejects.toMatchObject({ code: 'run_ended' });
    const forged = mintRunTicket(claims, 'guess').ticket;
    await expect(withRunTicket(forged, ask)).rejects.toMatchObject({ code: 'invalid_run_ticket' });
    expect(resolveServers).not.toHaveBeenCalled();
  });

  it('is the key of a server from the database, once, and only while it is the same key', async () => {
    const mark = markSecret('sealed:key');
    const apiKey = { source: 'admin' as const, authorization_type: 'bearer' as const };
    const secretMarks = { apiKey: mark };
    const server = { ...config, dbId: 'db-1', secretMarks };
    resolveServers.mockResolvedValue({ [NAME]: { ...server, apiKey: { ...apiKey, key: 'key' } } });
    const held = { ...server, apiKey: { ...apiKey, key: mark } };
    await run(async () => {
      await expect(openServer(held)).resolves.toMatchObject({ apiKey: { key: 'key' } });
    });
    const old = { ...held, apiKey: { ...apiKey, key: 'old' }, secretMarks: { apiKey: 'old' } };
    await expect(run(() => openServer(old))).rejects.toMatchObject({ code: 'server_changed' });
    /** Outside of a run that was handed over nothing is asked. */
    await expect(openServer(held)).resolves.toBe(held);
  });

  it('is what the user saved for a server, and no other plugin', async () => {
    const saved = [{ pluginKey: 'mcp_notes', authField: 'TOKEN', value: 'v3:mine' }];
    findPluginAuthsByKeys.mockResolvedValue(saved);
    const stored = jest.fn().mockResolvedValue(saved);
    const query = { userId: 'user-1', pluginKeys: ['mcp_notes'] };
    const read = () => getPluginAuthMap({ ...query, findPluginAuthsByKeys: stored });
    await expect(run(read)).resolves.toEqual({ mcp_notes: { TOKEN: 'mine' } });
    expect(findPluginAuthsByKeys).toHaveBeenCalledWith(query);
    await expect(run(() => secrets.servers.values(['weather']))).rejects.toMatchObject({
      code: 'invalid_token_request',
    });
  });

  it('is asked for at once before a tool call, without a look at the store', async () => {
    const saved = [{ pluginKey: 'mcp_notes', authField: 'TOKEN', value: 'v3:mine' }];
    findPluginAuthsByKeys.mockResolvedValue(saved);
    const stored = jest.fn();
    const serverConfig = { ...config, customUserVars: { TOKEN: { title: 'T', description: '' } } };
    const read = () =>
      loadCurrentUserVars({
        serverConfig,
        userId: 'user-1',
        serverName: NAME,
        findPluginAuthsByKeys: stored,
      });
    await expect(run(read)).resolves.toEqual({ TOKEN: 'mine' });
    expect(stored).not.toHaveBeenCalled();
    findPluginAuthsByKeys.mockResolvedValue([]);
    await expect(run(read)).rejects.toThrow('which are not set');
    findPluginAuthsByKeys.mockRejectedValue(new Error('down'));
    await expect(run(read)).rejects.toThrow('could not be read');
  });

  it('has a server inspected again, and says nothing of it', async () => {
    await expect(run(() => secrets.servers.inspect(NAME))).resolves.toBeUndefined();
    expect(recover).toHaveBeenCalledWith(NAME, config, 'user-1');
  });
});
