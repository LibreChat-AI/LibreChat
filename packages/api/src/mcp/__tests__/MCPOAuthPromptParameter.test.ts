/**
 * Tests handling of the OIDC `prompt` query parameter when `@modelcontextprotocol/sdk`
 * v1 builds MCP authorization URLs for scopes containing `offline_access`:
 *   - Configured or discovered `prompt` values (for example `?prompt=select_account`) must
 *     be preserved without appending a duplicate `&prompt=consent`
 *   - Setting `oauth.skip_offline_access_consent_prompt: true` omits the SDK-injected
 *     `prompt=consent` on both pre-configured and dynamically discovered flows
 *   - Pending flow replay retires stale flows when the prompt decision changes
 */

import * as net from 'net';
import * as http from 'http';
import { TokenExchangeMethodEnum } from 'librechat-data-provider';
import type { Socket } from 'net';
import { MCPOAuthHandler } from '~/mcp/oauth';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
  getTenantId: jest.fn(),
  SYSTEM_TENANT_ID: '__SYSTEM__',
  encryptV2: jest.fn(async (val: string) => `enc:${val}`),
  decryptV2: jest.fn(async (val: string) => val.replace(/^enc:/, '')),
}));

jest.mock('~/auth', () => ({
  ...jest.requireActual('~/auth'),
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
  isOAuthUrlAllowed: jest.fn(() => true),
}));

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

function trackSockets(httpServer: http.Server): () => Promise<void> {
  const sockets = new Set<Socket>();
  httpServer.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      httpServer.close(() => resolve());
    });
}

async function startOAuthDiscoveryServer(authorizationEndpointPath = '/oauth/authorize'): Promise<{
  serverUrl: string;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverUrl = `${baseUrl}/mcp`;
  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? '';
    if (reqUrl.startsWith('/.well-known/oauth-protected-resource')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          resource: serverUrl,
          authorization_servers: [baseUrl],
          scopes_supported: ['https://graph.microsoft.com/Mail.Read', 'offline_access'],
        }),
      );
      return;
    }
    if (reqUrl.startsWith('/.well-known/oauth-authorization-server')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}${authorizationEndpointPath}`,
          token_endpoint: `${baseUrl}/oauth/token`,
          registration_endpoint: `${baseUrl}/oauth/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        }),
      );
      return;
    }
    if (reqUrl.startsWith('/oauth/register') && req.method === 'POST') {
      req.on('data', () => undefined);
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            client_id: 'dcr-client-id',
            client_secret: 'dcr-client-secret',
            redirect_uris: ['http://localhost:3080/api/mcp/entra-dcr/oauth/callback'],
          }),
        );
      });
      return;
    }
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
    res.end();
  });
  const close = trackSockets(server);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { serverUrl, baseUrl, close };
}

describe('MCP OAuth prompt parameter reconciliation', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('pre-configured OAuth path', () => {
    it('keeps prompt=consent when offline_access is requested and no prompt is configured', async () => {
      const { serverUrl, close } = await startOAuthDiscoveryServer();
      try {
        const { authorizationUrl, flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
          'entra-default',
          serverUrl,
          'user-1',
          {},
          {
            authorization_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize',
            token_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/token',
            client_id: 'test-client',
            client_secret: 'test-secret',
            scope: 'https://graph.microsoft.com/Mail.Read offline_access',
            token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
          },
        );

        expect(new URL(authorizationUrl).searchParams.getAll('prompt')).toEqual(['consent']);
        expect(flowMetadata.skipOfflineAccessConsentPrompt).toBeUndefined();
      } finally {
        await close();
      }
    });

    it('preserves an explicit prompt on authorization_url without duplicating prompt=consent', async () => {
      const { serverUrl, close } = await startOAuthDiscoveryServer();
      try {
        const { authorizationUrl } = await MCPOAuthHandler.initiateOAuthFlow(
          'entra-select-account',
          serverUrl,
          'user-1',
          {},
          {
            authorization_url:
              'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize?prompt=select_account',
            token_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/token',
            client_id: 'test-client',
            client_secret: 'test-secret',
            scope: 'https://graph.microsoft.com/Mail.Read offline_access',
            token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
          },
        );

        expect(new URL(authorizationUrl).searchParams.getAll('prompt')).toEqual(['select_account']);
      } finally {
        await close();
      }
    });

    it('deduplicates explicit prompt=consent on authorization_url', async () => {
      const { serverUrl, close } = await startOAuthDiscoveryServer();
      try {
        const { authorizationUrl } = await MCPOAuthHandler.initiateOAuthFlow(
          'entra-explicit-consent',
          serverUrl,
          'user-1',
          {},
          {
            authorization_url:
              'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize?prompt=consent',
            token_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/token',
            client_id: 'test-client',
            client_secret: 'test-secret',
            scope: 'https://graph.microsoft.com/Mail.Read offline_access',
            token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
          },
        );

        expect(new URL(authorizationUrl).searchParams.getAll('prompt')).toEqual(['consent']);
      } finally {
        await close();
      }
    });

    it('preserves explicit prompt=consent on authorization_url even when skip_offline_access_consent_prompt is true', async () => {
      const { serverUrl, close } = await startOAuthDiscoveryServer();
      try {
        const { authorizationUrl } = await MCPOAuthHandler.initiateOAuthFlow(
          'entra-explicit-consent-with-skip',
          serverUrl,
          'user-1',
          {},
          {
            authorization_url:
              'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize?prompt=consent',
            token_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/token',
            client_id: 'test-client',
            client_secret: 'test-secret',
            scope: 'https://graph.microsoft.com/Mail.Read offline_access',
            token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
            skip_offline_access_consent_prompt: true,
          },
        );

        expect(new URL(authorizationUrl).searchParams.getAll('prompt')).toEqual(['consent']);
      } finally {
        await close();
      }
    });

    it('omits prompt=consent when skip_offline_access_consent_prompt is true', async () => {
      const { serverUrl, close } = await startOAuthDiscoveryServer();
      try {
        const { authorizationUrl, flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
          'entra-admin-consent',
          serverUrl,
          'user-1',
          {},
          {
            authorization_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize',
            token_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/token',
            client_id: 'test-client',
            client_secret: 'test-secret',
            scope: 'https://graph.microsoft.com/Mail.Read offline_access',
            token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
            skip_offline_access_consent_prompt: true,
          },
        );

        const params = new URL(authorizationUrl).searchParams;
        expect(params.has('prompt')).toBe(false);
        expect(params.get('scope')).toBe('https://graph.microsoft.com/Mail.Read offline_access');
        expect(flowMetadata.skipOfflineAccessConsentPrompt).toBe(true);
      } finally {
        await close();
      }
    });
  });

  describe('discovered OAuth path', () => {
    it('omits SDK-injected prompt=consent when skip_offline_access_consent_prompt is true', async () => {
      const { serverUrl, close } = await startOAuthDiscoveryServer('/oauth/authorize');
      try {
        const { authorizationUrl, flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
          'entra-dcr',
          serverUrl,
          'user-1',
          {},
          {
            skip_offline_access_consent_prompt: true,
          },
        );

        const params = new URL(authorizationUrl).searchParams;
        expect(params.has('prompt')).toBe(false);
        expect(params.get('scope')).toBe('https://graph.microsoft.com/Mail.Read offline_access');
        expect(flowMetadata.skipOfflineAccessConsentPrompt).toBe(true);
      } finally {
        await close();
      }
    });

    it('preserves discovered endpoint prompt without duplicating prompt=consent', async () => {
      const { serverUrl, close } = await startOAuthDiscoveryServer(
        '/oauth/authorize?prompt=select_account',
      );
      try {
        const { authorizationUrl } = await MCPOAuthHandler.initiateOAuthFlow(
          'entra-dcr',
          serverUrl,
          'user-1',
          {},
          {},
        );

        expect(new URL(authorizationUrl).searchParams.getAll('prompt')).toEqual(['select_account']);
      } finally {
        await close();
      }
    });
  });

  describe('matchesPromptParameterDecision', () => {
    it('matches when skip_offline_access_consent_prompt is unchanged', () => {
      expect(MCPOAuthHandler.matchesPromptParameterDecision({}, {})).toBe(true);
      expect(
        MCPOAuthHandler.matchesPromptParameterDecision(
          { skipOfflineAccessConsentPrompt: true },
          { skip_offline_access_consent_prompt: true },
        ),
      ).toBe(true);
    });

    it('retires pending flows when skip_offline_access_consent_prompt flips', () => {
      expect(
        MCPOAuthHandler.matchesPromptParameterDecision(
          {},
          { skip_offline_access_consent_prompt: true },
        ),
      ).toBe(false);
      expect(
        MCPOAuthHandler.matchesPromptParameterDecision(
          { skipOfflineAccessConsentPrompt: true },
          {},
        ),
      ).toBe(false);
    });

    it('retires pre-configured pending flows when authorization_url prompt changes', () => {
      const baseConfig = {
        token_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/token',
        client_id: 'test-client',
      };
      expect(
        MCPOAuthHandler.matchesPromptParameterDecision(
          {
            metadata: {
              authorization_endpoint:
                'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize',
              token_endpoint: baseConfig.token_url,
              issuer: 'https://login.microsoftonline.test/tenant/v2.0',
            },
          },
          {
            ...baseConfig,
            authorization_url:
              'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize?prompt=select_account',
          },
        ),
      ).toBe(false);
    });

    it('ignores unused partial authorization_url when flow uses discovered endpoints', () => {
      expect(
        MCPOAuthHandler.matchesPromptParameterDecision(
          {
            metadata: {
              authorization_endpoint: 'https://discovered.example.test/authorize',
              token_endpoint: 'https://discovered.example.test/token',
              issuer: 'https://discovered.example.test',
            },
          },
          {
            authorization_url: 'https://unused.example.test/authorize?prompt=select_account',
          },
        ),
      ).toBe(true);
    });

    it('handles legacy metadata without authorization_endpoint', () => {
      const baseConfig = {
        token_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/token',
        client_id: 'test-client',
      };
      expect(
        MCPOAuthHandler.matchesPromptParameterDecision(undefined, {
          ...baseConfig,
          authorization_url: 'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize',
        }),
      ).toBe(true);
      expect(
        MCPOAuthHandler.matchesPromptParameterDecision(undefined, {
          ...baseConfig,
          authorization_url:
            'https://login.microsoftonline.test/tenant/oauth2/v2.0/authorize?prompt=select_account',
        }),
      ).toBe(false);
    });
  });
});
