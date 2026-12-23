import { getTenantId } from '@librechat/data-schemas';
import type { AppConfig, IUser, TokenMethods } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { OpenIDSessionRefreshService } from '~/auth/openid/session';
import type { MCPServersRegistry } from './registry/MCPServersRegistry';
import type { MCPAuthorizationPublicationDeps } from './authorization';
import type { UpstreamTokenProvider } from './oauth/obo';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPManager } from './MCPManager';
import type { MCPOAuthTokens } from './oauth';
import type * as t from './types';
import { prepareMCPAuthorizationMutation } from './authorization';
import { createAuthIdentityContext } from '~/utils/identity';

type Registry = Pick<
  MCPServersRegistry,
  'ensureConfigServers' | 'getServerConfig' | 'recoverServerConfig' | 'isAppServerConfig'
>;
type Manager = Pick<MCPManager, 'clearCatalogRecoveryState'>;

export interface MCPSessionDeps<M extends Manager>
  extends Pick<
      MCPAuthorizationPublicationDeps,
      'invalidateRecoveryGeneration' | 'persistPublicationRetry' | 'clearPublicationRetry'
    >,
    Pick<OpenIDSessionRefreshService, 'createOpenIDSessionTokenProvider'> {
  getManager: () => M;
  getRegistry: () => Registry;
  getFlowManager: () => FlowStateManager<MCPOAuthTokens | null>;
  tokenMethods: TokenMethods;
}

export interface MCPSession<M extends Manager>
  extends Registry,
    Pick<MCPSessionDeps<M>, 'getManager' | 'getFlowManager' | 'tokenMethods'> {
  createOAuthCredentialsChanging: (request: {
    config?: Pick<AppConfig, 'mcpSettings'>;
  }) => NonNullable<t.UserConnectionContext['onOAuthCredentialsChanging']>;
  createUpstreamTokenProvider: (
    request: Request,
    response: Response,
    user: IUser,
  ) => UpstreamTokenProvider;
}

/** What a request of a signed-in person, outside a chat, needs to use that person's MCP servers. */
export function createMCPSession<M extends Manager>({
  getManager,
  getRegistry,
  tokenMethods,
  getFlowManager,
  clearPublicationRetry,
  persistPublicationRetry,
  invalidateRecoveryGeneration,
  createOpenIDSessionTokenProvider,
}: MCPSessionDeps<M>): MCPSession<M> {
  return {
    getManager,
    tokenMethods,
    getFlowManager,
    ensureConfigServers: (...args) => getRegistry().ensureConfigServers(...args),
    getServerConfig: (...args) => getRegistry().getServerConfig(...args),
    recoverServerConfig: (...args) => getRegistry().recoverServerConfig(...args),
    isAppServerConfig: (...args) => getRegistry().isAppServerConfig(...args),
    createOAuthCredentialsChanging: ({ config }) => {
      const recovery = config?.mcpSettings?.catalogRecovery;
      return (scope) =>
        prepareMCPAuthorizationMutation(scope, {
          clearPublicationRetry,
          persistPublicationRetry,
          invalidateRecoveryGeneration,
          clearLocalRecovery: (userId, serverName, generation) =>
            getManager()?.clearCatalogRecoveryState?.(userId, serverName, generation),
          retryDelaysMs: recovery?.authorizationFenceRetryMs,
          attemptTimeoutMs: recovery?.authorizationFenceTimeoutMs,
        });
    },
    createUpstreamTokenProvider: (req, res, user) =>
      createOpenIDSessionTokenProvider({
        req,
        res,
        user,
        identityContext: createAuthIdentityContext({ user, tenantId: getTenantId() }),
        tokenPreference: 'access_token',
      }),
  };
}
