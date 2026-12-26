import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from './types';
import type { ParsedServerConfig } from '~/mcp/types';
import { rollbackMCPOAuthTokens } from './rollback';
import { MCPOAuthHandler } from './handler';
import { MCPTokenStorage } from './tokens';

const flow = {
  serverName: 'docs',
  userId: 'user-1',
  serverUrl: 'https://mcp.example.com/mcp',
  state: 'state',
  clientSource: 'configured',
  clientInfo: { client_id: 'client', client_secret: 'secret' },
  metadata: {
    issuer: 'https://auth.example.com',
    authorization_endpoint: 'https://auth.example.com/authorize',
    token_endpoint: 'https://auth.example.com/token',
    revocation_endpoint: 'https://auth.example.com/revoke',
    response_types_supported: ['code'],
  },
  allowedDomains: ['auth.example.com'],
  allowedAddresses: null,
} as MCPOAuthFlowMetadata;

const tokens: MCPOAuthTokens = {
  access_token: 'access',
  refresh_token: 'refresh',
  token_type: 'Bearer',
  obtained_at: 1,
  credential_set_id: 'set-1',
};

function rollback(oauth: ParsedServerConfig['oauth'], revoke = jest.fn()) {
  const deleteTokens = jest.fn();
  const proxy = { proxyUrl: 'http://proxy.example.com:8080' };
  const done = rollbackMCPOAuthTokens(
    {
      serverName: 'docs',
      flow,
      tokens,
      target: {
        config: { type: 'streamable-http', url: flow.serverUrl, oauth },
        oauthHeaders: { 'X-Gateway': 'key' },
        proxy,
      },
    },
    {
      oauthHandler: {
        buildStoredClientMetadata: MCPOAuthHandler.buildStoredClientMetadata,
        revokeOAuthToken: revoke,
      },
      tokenStorage: MCPTokenStorage,
      deleteTokens,
    },
  );
  return { done, revoke, deleteTokens, proxy };
}

function expectDeleted(deleteTokens: jest.Mock) {
  expect(deleteTokens.mock.calls.map(([filter]) => filter)).toEqual(
    ['mcp_oauth_client', 'mcp_oauth', 'mcp_oauth_refresh'].map((type) =>
      expect.objectContaining({ userId: 'user-1', type, metadataCredentialSetId: 'set-1' }),
    ),
  );
}

describe('rollbackMCPOAuthTokens', () => {
  it.each([[undefined], [true]])(
    'revokes both tokens when revoke_on_disconnect is %s',
    async (value) => {
      const { done, revoke, deleteTokens, proxy } = rollback({
        token_url: 'https://auth.example.com/token',
        revoke_on_disconnect: value,
      });
      await done;

      expect(revoke.mock.calls.map(([, token, type]) => [token, type])).toEqual([
        ['access', 'access'],
        ['refresh', 'refresh'],
      ]);
      expect(revoke).toHaveBeenCalledWith(
        'docs',
        'access',
        'access',
        expect.objectContaining({
          clientId: 'client',
          clientSecret: 'secret',
          clientSource: 'configured',
          tokenEndpoint: 'https://auth.example.com/token',
          configuredTokenEndpoint: 'https://auth.example.com/token',
          revocationEndpoint: 'https://auth.example.com/revoke',
        }),
        { 'X-Gateway': 'key' },
        ['auth.example.com'],
        null,
        proxy,
      );
      expectDeleted(deleteTokens);
    },
  );

  it('only deletes the stored tokens when the server opts out of revocation', async () => {
    const { done, revoke, deleteTokens } = rollback({ revoke_on_disconnect: false });
    await done;

    expect(revoke).not.toHaveBeenCalled();
    expectDeleted(deleteTokens);
  });

  it('still tries the refresh token and deletes locally when the provider refuses', async () => {
    const { done, revoke, deleteTokens } = rollback(
      {},
      jest.fn().mockRejectedValue(new Error('503')),
    );
    await done;

    expect(revoke).toHaveBeenCalledTimes(2);
    expectDeleted(deleteTokens);
  });
});
