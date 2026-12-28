import { Keyv } from 'keyv';
import { createServer } from 'node:http';
import { encryptV2 } from '@librechat/data-schemas';
import type { IToken } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { MCPOAuthTokens } from './types';
import { cleanupMCPServerOAuth, MCPOAuthRevocationError } from './cleanup';
import { resetHardenedOAuthFetchDispatchers } from './hardenedFetch';
import { FlowStateManager } from '~/flow/manager';
import { MCPOAuthHandler } from './handler';
import { MCPTokenStorage } from './tokens';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

describe('MCP OAuth revocation from stored credentials', () => {
  const requests: string[] = [];
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    requests.push(`${req.url} ${form.get('token_type_hint')} ${form.get('token')}`);
    res.writeHead(req.url === '/refuse' ? 503 : 200).end();
  });
  let url: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    resetHardenedOAuthFetchDispatchers();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  });

  const access = '/revoke access_token access';
  const refresh = '/revoke refresh_token refresh';
  it.each([
    ['valid', 'valid', 'registered', [access, refresh]],
    ['expired', 'valid', 'registered', [refresh]],
    ['missing', 'valid', 'registered', [refresh]],
    ['unreadable', 'valid', 'registered', [refresh]],
    ['valid', 'unreadable', 'registered', [access]],
    ['valid', 'missing', 'registered', [access]],
    ['expired', 'missing', 'registered', []],
    ['missing', 'missing', 'registered', []],
    ['valid', 'spent', 'registered', [access, refresh]],
    ['expired', 'spent', 'registered', [refresh]],
    ['missing', 'spent', 'removed', [refresh]],
    ['expired', 'valid', 'removed', [refresh]],
    ['missing', 'valid', 'no client', []],
    ['expired', 'valid', 'no endpoint', []],
    ['expired', 'valid', 'refused', ['/refuse refresh_token refresh']],
  ] as const)('access %s, refresh %s, server %s', async (state, renewal, mode, expected) => {
    requests.length = 0;
    const records = new Map<string, IToken>();
    async function add(type: string, value: string, metadata: Record<string, unknown> = {}) {
      const expired = type === 'mcp_oauth' && state === 'expired';
      records.set(type, {
        token:
          (type === 'mcp_oauth' && state === 'unreadable') ||
          (type === 'mcp_oauth_refresh' && renewal === 'unreadable')
            ? 'invalid'
            : await encryptV2(value),
        createdAt: new Date(),
        expiresAt: new Date(expired ? 0 : Date.now() + 60_000),
        metadata: new Map(Object.entries({ credential_set_id: 'set', ...metadata })),
      } as IToken);
    }
    if (state !== 'missing') await add('mcp_oauth', 'access');
    if (renewal !== 'missing') {
      await add('mcp_oauth_refresh', 'refresh', { refresh_spent: renewal === 'spent' });
    }
    if (mode !== 'no client') {
      await add('mcp_oauth_client', JSON.stringify({ client_id: 'fixture' }), {
        server_url: url,
        client_source: 'dynamic',
        token_endpoint: `${url}/token`,
        revocation_endpoint:
          mode === 'no endpoint' ? undefined : url + (mode === 'refused' ? '/refuse' : '/revoke'),
      });
    }
    const config = { type: 'streamable-http' as const, url, requiresOAuth: true };
    const cleanup = cleanupMCPServerOAuth({
      userId: 'user',
      pluginKey: 'mcp_docs',
      appConfig: { mcpSettings: { allowedAddresses: [new URL(url).host] } },
      serverConfigOverride: mode === 'removed' ? config : undefined,
      teardown: { strictRevocation: mode === 'refused' },
      dependencies: {
        flowManager: new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), {
          ttl: 60_000,
          ci: true,
        }),
        oauthHandler: MCPOAuthHandler,
        tokenStorage: MCPTokenStorage,
        findToken: async ({ type }) => records.get(type ?? '') ?? null,
        deleteTokens: async ({ type, token }) => ({
          deletedCount: type && records.get(type)?.token === token && records.delete(type) ? 1 : 0,
        }),
        getServerConfig: async () => config,
        ensureConfigServers: jest.fn(),
        isRegisteredOAuthServer: async () => true,
      },
    });
    if (mode === 'refused') {
      await expect(cleanup).rejects.toBeInstanceOf(MCPOAuthRevocationError);
    } else {
      await cleanup;
    }
    expect(records.size).toBe(0);
    expect(requests).toEqual(expected);
  });
});
