import { logger } from '@librechat/data-schemas';
import type { TokenMethods } from '@librechat/data-schemas';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from './types';
import type { MCPOAuthHandler } from './handler';
import type { MCPTokenStorage } from './tokens';
import type { MCPOAuthTarget } from './target';
import { getSafeErrorMetadata } from '~/utils/errors';
import { shouldRevokeTokens } from './cleanup';

interface RollbackParams {
  serverName: string;
  flow: MCPOAuthFlowMetadata;
  target: MCPOAuthTarget;
  tokens: MCPOAuthTokens;
}

export interface MCPOAuthRollbackDeps {
  oauthHandler: Pick<typeof MCPOAuthHandler, 'buildStoredClientMetadata' | 'revokeOAuthToken'>;
  tokenStorage: Pick<typeof MCPTokenStorage, 'deleteUserTokens'>;
  deleteTokens: TokenMethods['deleteTokens'];
}

/**
 * Discards the tokens a sign-in stored before it was cancelled: revokes them at the provider,
 * unless the server opts out, then deletes that credential set locally. Revocation is best effort.
 */
export async function rollbackMCPOAuthTokens(
  { serverName, flow, target, tokens }: RollbackParams,
  { oauthHandler, tokenStorage, deleteTokens }: MCPOAuthRollbackDeps,
): Promise<void> {
  const { config, oauthHeaders, proxy } = target;
  if (shouldRevokeTokens(config)) {
    const stored = oauthHandler.buildStoredClientMetadata(
      flow.metadata,
      flow.resourceMetadata,
      flow.serverUrl,
      flow.clientSource,
    );
    const metadata: Parameters<typeof MCPOAuthHandler.revokeOAuthToken>[3] = {
      serverUrl: flow.serverUrl,
      clientId: flow.clientInfo?.client_id ?? '',
      clientSecret: flow.clientInfo?.client_secret ?? '',
      clientSource: flow.clientSource,
      tokenEndpoint: stored?.token_endpoint,
      configuredTokenEndpoint: config.oauth?.token_url,
      configuredRevocationEndpoint: config.oauth?.revocation_endpoint,
      revocationEndpoint: stored?.revocation_endpoint,
      revocationEndpointAuthMethodsSupported: stored?.revocation_endpoint_auth_methods_supported,
    };
    for (const [type, token] of [
      ['access', tokens.access_token],
      ['refresh', tokens.refresh_token],
    ] as const) {
      if (!token) {
        continue;
      }
      try {
        await oauthHandler.revokeOAuthToken(
          serverName,
          token,
          type,
          metadata,
          oauthHeaders,
          flow.allowedDomains,
          flow.allowedAddresses,
          proxy,
        );
      } catch (error) {
        logger.warn(
          `[MCP OAuth] Failed to revoke ${type} token after callback cancellation:`,
          getSafeErrorMetadata(error),
        );
      }
    }
  }
  await tokenStorage.deleteUserTokens({
    userId: flow.userId,
    serverName,
    deleteToken: async (filter) => {
      await deleteTokens({ ...filter, metadataCredentialSetId: tokens.credential_set_id });
    },
  });
}
