import dns from 'node:dns';
import http from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { resetHardenedOAuthFetchDispatchers } from './hardenedFetch';
import { MCPOAuthHandler } from './handler';

const SERVER_URL = 'http://mcp.example.com/mcp';
const ISSUER = 'http://auth.example.com';

const metadata = (scopes: string[], grantTypes: string[]) => ({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  registration_endpoint: `${ISSUER}/register`,
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
  grant_types_supported: grantTypes,
  scopes_supported: scopes,
});

/** Serves discovery, registration (capturing bodies) and token endpoints. */
async function startProvider(responses: Record<string, object>) {
  const paths: string[] = [];
  const bodies: Record<string, string> = {};
  const server = http.createServer((request, response) => {
    const path = request.url ?? '';
    paths.push(path);
    let raw = '';
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    request.on('end', () => {
      if (raw) bodies[path] = raw;
      const body = responses[path];
      response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, paths, bodies, port: (server.address() as AddressInfo).port };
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

describe('offline_access scope selection from the authorization server metadata', () => {
  type LookupCallback = (error: Error | null, addresses: dns.LookupAddress[]) => void;
  const initialProxy = process.env.PROXY;
  let provider: Awaited<ReturnType<typeof startProvider>>;
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  let responses: Record<string, object>;

  beforeEach(async () => {
    responses = {
      '/.well-known/oauth-protected-resource/mcp': {
        resource: SERVER_URL,
        authorization_servers: [ISSUER],
        scopes_supported: ['mcp:read'],
      },
      '/.well-known/oauth-authorization-server': metadata(
        ['mcp:read', 'offline_access'],
        ['authorization_code', 'refresh_token'],
      ),
      '/register': {
        client_id: 'registered',
        token_endpoint_auth_method: 'none',
        redirect_uris: ['http://localhost/callback'],
      },
    };
    provider = await startProvider(responses);
    proxy = await startProxy(provider.port);
    process.env.PROXY = proxy.url;
    config = { type: 'streamable-http', url: SERVER_URL };
    const lookup = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    lookup.mockImplementation((_host: string, _options: object, callback: LookupCallback) =>
      process.nextTick(callback, null, [{ address: '8.8.8.8', family: 4 }]),
    );
  });

  afterEach(async () => {
    resetHardenedOAuthFetchDispatchers();
    jest.restoreAllMocks();
    if (initialProxy == null) delete process.env.PROXY;
    else process.env.PROXY = initialProxy;
    await Promise.all([close(provider.server), close(proxy.server)]);
  });

  const initiate = async (oauthConfig?: Parameters<typeof MCPOAuthHandler.initiateOAuthFlow>[4]) =>
    MCPOAuthHandler.initiateOAuthFlow(
      `server-${expect.getState().currentTestName}`,
      SERVER_URL,
      'user',
      {},
      oauthConfig,
      undefined,
      undefined,
      undefined,
      undefined,
      { proxyUrl: proxy.url },
    );

  it('asks for offline_access where only the authorization server lists it', async () => {
    const { authorizationUrl } = await initiate();
    const registeredScope = String(JSON.parse(provider.bodies['/register'] ?? '{}').scope ?? '');
    expect(registeredScope.split(' ')).toContain('offline_access');
    expect(registeredScope.split(' ')).toContain('mcp:read');
    const authorizeScope = new URL(authorizationUrl).searchParams.get('scope') ?? '';
    expect(authorizeScope.split(' ')).toContain('offline_access');
    expect(authorizeScope.split(' ')).toContain('mcp:read');
  });

  it('does not duplicate offline_access when the resource metadata already lists it', async () => {
    responses['/.well-known/oauth-protected-resource/mcp'] = {
      resource: SERVER_URL,
      authorization_servers: [ISSUER],
      scopes_supported: ['mcp:read', 'offline_access'],
    };
    const { authorizationUrl } = await initiate();
    const registeredScope = String(JSON.parse(provider.bodies['/register'] ?? '{}').scope ?? '');
    expect(registeredScope.split(' ').filter((value) => value === 'offline_access')).toHaveLength(
      1,
    );
    const authorizeScope = new URL(authorizationUrl).searchParams.get('scope') ?? '';
    expect(authorizeScope.split(' ').filter((value) => value === 'offline_access')).toHaveLength(1);
  });

  it('leaves an explicitly configured scope untouched', async () => {
    const { authorizationUrl } = await initiate({ scope: 'mcp:custom' });
    // Registration has never read the configured scope, so only assert that the
    // augmentation stays out of both requests when the admin pinned one.
    const registeredScope = String(JSON.parse(provider.bodies['/register'] ?? '{}').scope ?? '');
    expect(registeredScope.split(' ')).not.toContain('offline_access');
    expect(new URL(authorizationUrl).searchParams.get('scope')).toBe('mcp:custom');
  });

  it('does not ask for offline_access without the refresh_token grant', async () => {
    responses['/.well-known/oauth-authorization-server'] = metadata(
      ['mcp:read', 'offline_access'],
      ['authorization_code'],
    );
    const { authorizationUrl } = await initiate();
    const registeredScope = String(JSON.parse(provider.bodies['/register'] ?? '{}').scope ?? '');
    expect(registeredScope.split(' ')).not.toContain('offline_access');
    expect(new URL(authorizationUrl).searchParams.get('scope')).not.toContain('offline_access');
  });

  it('does not invent offline_access when the authorization server does not list it', async () => {
    responses['/.well-known/oauth-authorization-server'] = metadata(
      ['mcp:read'],
      ['authorization_code', 'refresh_token'],
    );
    const { authorizationUrl } = await initiate();
    const registeredScope = String(JSON.parse(provider.bodies['/register'] ?? '{}').scope ?? '');
    expect(registeredScope.split(' ')).not.toContain('offline_access');
    expect(new URL(authorizationUrl).searchParams.get('scope')).not.toContain('offline_access');
  });
});
