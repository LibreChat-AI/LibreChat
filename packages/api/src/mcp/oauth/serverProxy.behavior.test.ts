import dns from 'node:dns';
import { Keyv } from 'keyv';
import http from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from './types';
import { MCPServerInspector } from '~/mcp/registry/MCPServerInspector';
import { resetHardenedOAuthFetchDispatchers } from './hardenedFetch';
import { FlowStateManager } from '~/flow/manager';
import { cleanupMCPServerOAuth } from './cleanup';
import { MCPOAuthHandler } from './handler';
import { MCPTokenStorage } from './tokens';

const SERVER_URL = 'http://mcp.example.com/mcp';
const ISSUER = 'http://auth.example.com';
const TOKENS = { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer' };
const METADATA = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  registration_endpoint: `${ISSUER}/register`,
  revocation_endpoint: `${ISSUER}/revoke`,
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
};
const RESPONSES: Record<string, object> = {
  '/.well-known/oauth-protected-resource/mcp': {
    resource: SERVER_URL,
    authorization_servers: [ISSUER],
  },
  '/.well-known/oauth-authorization-server': METADATA,
  '/register': {
    client_id: 'registered',
    token_endpoint_auth_method: 'none',
    redirect_uris: ['http://localhost/callback'],
  },
  '/token': TOKENS,
  '/revoke': {},
};

/** Answers for every host of the test, and is reachable only through a proxy. */
async function startProvider() {
  const paths: string[] = [];
  const server = http.createServer((request, response) => {
    const path = request.url ?? '';
    paths.push(path);
    const body = RESPONSES[path];
    response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, paths, port: (server.address() as AddressInfo).port };
}

async function startProxy(targetPort: number) {
  const asked: string[] = [];
  const server = http.createServer();
  server.on('connect', (request, client: Socket) => {
    asked.push(request.url ?? '');
    const upstream = connect(targetPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const close = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

describe("OAuth requests of a server with its own proxy, next to the environment's", () => {
  type LookupCallback = (error: Error | null, addresses: dns.LookupAddress[]) => void;
  const initial = process.env.PROXY;
  let provider: Awaited<ReturnType<typeof startProvider>>;
  let own: Awaited<ReturnType<typeof startProxy>>;
  let shared: Awaited<ReturnType<typeof startProxy>>;
  let config: ParsedServerConfig;

  beforeEach(async () => {
    provider = await startProvider();
    [own, shared] = await Promise.all([startProxy(provider.port), startProxy(provider.port)]);
    process.env.PROXY = shared.url;
    config = { type: 'streamable-http', url: SERVER_URL, proxy: own.url };
    const lookup = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    lookup.mockImplementation((_host: string, _options: object, callback: LookupCallback) =>
      process.nextTick(callback, null, [{ address: '8.8.8.8', family: 4 }]),
    );
  });

  afterEach(async () => {
    resetHardenedOAuthFetchDispatchers();
    jest.restoreAllMocks();
    if (initial == null) delete process.env.PROXY;
    else process.env.PROXY = initial;
    await Promise.all([close(own.server), close(shared.server), close(provider.server)]);
  });

  function expectOwnProxy(paths: string[]) {
    expect(provider.paths).toEqual(expect.arrayContaining(paths));
    expect(own.asked).toContain('8.8.8.8:80');
    expect(shared.asked).toEqual([]);
  }

  it('detects OAuth through it when the server is inspected', async () => {
    const inspected = await MCPServerInspector.inspect('docs', config);
    expect(inspected.requiresOAuth).toBe(true);
    expectOwnProxy(['/.well-known/oauth-protected-resource/mcp']);
  });

  it('discovers, registers and exchanges the code through it', async () => {
    const flows = new FlowStateManager<MCPOAuthTokens>(new Keyv(), { ttl: 60_000, ci: true });
    const proxy = { proxyUrl: own.url };
    const { flowId, flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
      'docs',
      SERVER_URL,
      'user',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      proxy,
    );
    expectOwnProxy(['/.well-known/oauth-authorization-server', '/register']);
    expect(JSON.stringify(flowMetadata)).not.toContain(own.url);

    await MCPOAuthHandler.initializeAttempt(flowId, flowMetadata, null, flows);
    const tokens = await MCPOAuthHandler.completeOAuthFlow(
      flowId,
      'code',
      flows,
      {},
      undefined,
      undefined,
      undefined,
      proxy,
    );
    expect(tokens).toMatchObject(TOKENS);
    expectOwnProxy(['/token']);
  });

  it.each<[string, Parameters<typeof MCPOAuthHandler.refreshOAuthTokens>[1], object | undefined]>([
    [
      'stored client',
      { serverName: 'docs', clientInfo: { client_id: 'registered' }, serverUrl: ISSUER },
      undefined,
    ],
    [
      'configured client',
      { serverName: 'docs' },
      { client_id: 'configured', token_url: `${ISSUER}/token` },
    ],
    ['discovered endpoint', { serverName: 'docs', serverUrl: ISSUER }, undefined],
  ])('refreshes through it with a %s', async (_case, metadata, oauth) => {
    const tokens = await MCPOAuthHandler.refreshOAuthTokens(
      'refresh',
      metadata,
      {},
      oauth,
      undefined,
      undefined,
      undefined,
      { proxyUrl: own.url },
    );
    expect(tokens).toMatchObject(TOKENS);
    expectOwnProxy(['/token']);
  });

  it('revokes both tokens through it when the server is removed', async () => {
    const record = { token: 'encrypted', metadata: { credential_set_id: 'set' } };
    await cleanupMCPServerOAuth({
      userId: 'user',
      pluginKey: 'mcp_docs',
      serverConfigOverride: { ...config, requiresOAuth: true } as ParsedServerConfig,
      /** A removed server is a stored one, whose proxy needs an exemption at a private address. */
      appConfig: { mcpSettings: { allowedAddresses: [new URL(own.url).host] } },
      dependencies: {
        flowManager: new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), {
          ttl: 60_000,
          ci: true,
        }),
        oauthHandler: MCPOAuthHandler,
        tokenStorage: {
          deleteUserTokens: jest.fn(),
          assertCredentialSetBinding: MCPTokenStorage.assertCredentialSetBinding,
          getRevocationTokens: async () => ({
            ...TOKENS,
            credential_set_id: 'set',
            obtained_at: 1,
          }),
          getClientInfoAndMetadata: async () => ({
            clientInfo: { client_id: 'registered' },
            clientMetadata: {
              ...METADATA,
              server_url: SERVER_URL,
              client_source: 'dynamic',
              credential_set_id: 'set',
            },
          }),
        },
        findToken: jest.fn().mockResolvedValue(record),
        deleteTokens: jest.fn(),
        getServerConfig: jest.fn(),
        ensureConfigServers: jest.fn(),
        isRegisteredOAuthServer: jest.fn(),
      },
    });
    expect(provider.paths).toEqual(['/revoke', '/revoke']);
    expectOwnProxy(['/revoke']);
  });
});
