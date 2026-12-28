import { Keyv } from 'keyv';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { encryptV2, createModels, createMethods } from '@librechat/data-schemas';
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
  const connection = new mongoose.Mongoose();
  let mongo: MongoMemoryServer;
  let storage: ReturnType<typeof createMethods>;
  let url: string;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    // Keep expired records present until cleanup, independent of Mongo's TTL monitor.
    await connection.connect(mongo.getUri(), { autoIndex: false });
    createModels(connection);
    storage = createMethods(connection);
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    resetHardenedOAuthFetchDispatchers();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await connection.disconnect();
    await mongo?.stop();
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
    ['valid', 'valid', 'legacy', []],
    ['expired', 'valid', 'legacy', []],
    ['missing', 'valid', 'no client', []],
    ['expired', 'valid', 'no endpoint', []],
    ['expired', 'valid', 'refused', ['/refuse refresh_token refresh']],
  ] as const)('access %s, refresh %s, server %s', async (state, renewal, mode, expected) => {
    requests.length = 0;
    const userId = new mongoose.Types.ObjectId().toString();
    const metadata = mode === 'legacy' ? {} : { credential_set_id: 'set' };
    const refreshKey = { userId, type: 'mcp_oauth_refresh', identifier: 'mcp:docs:refresh' };
    const sibling = { ...refreshKey, identifier: 'mcp:other:refresh' };
    const other = { ...refreshKey, userId: new mongoose.Types.ObjectId().toString() };
    if (state !== 'missing') {
      await storage.createToken({
        userId,
        type: 'mcp_oauth',
        identifier: 'mcp:docs',
        token: state === 'unreadable' ? 'invalid' : await encryptV2('access'),
        expiresIn: state === 'expired' ? -1 : 3600,
        metadata,
      });
    }
    if (renewal !== 'missing') {
      const record = {
        token: renewal === 'unreadable' ? 'invalid' : await encryptV2('refresh'),
        expiresIn: 3600,
        metadata: { ...metadata, refresh_spent: renewal === 'spent' },
      };
      // The same stored value under another user or server must survive.
      await Promise.all(
        [sibling, other, refreshKey].map((key) => storage.createToken({ ...key, ...record })),
      );
    }
    if (mode !== 'no client') {
      await storage.createToken({
        userId,
        type: 'mcp_oauth_client',
        identifier: 'mcp:docs:client',
        token: await encryptV2(JSON.stringify({ client_id: 'fixture' })),
        expiresIn: 3600,
        metadata: {
          ...metadata,
          server_url: url,
          client_source: 'dynamic',
          token_endpoint: `${url}/token`,
          revocation_endpoint:
            mode === 'no endpoint' ? undefined : url + (mode === 'refused' ? '/refuse' : '/revoke'),
        },
      });
    }
    const config = { type: 'streamable-http' as const, url, requiresOAuth: true };
    const cleanup = cleanupMCPServerOAuth({
      userId,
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
        findToken: storage.findToken,
        deleteTokens: storage.deleteTokens,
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
    await expect(storage.findToken({ userId, identifier: /^mcp:docs(:|$)/ })).resolves.toBeNull();
    if (renewal !== 'missing') {
      await expect(storage.findToken(sibling)).resolves.toBeTruthy();
      await expect(storage.findToken(other)).resolves.toBeTruthy();
    }
    expect(requests).toEqual(expected);
  });
});
