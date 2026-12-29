import { logger } from '@librechat/data-schemas';
import { resolveMCPAppsPolicy } from 'librechat-data-provider';
import type { MCPReinitializeResponse, TMCPAppsPolicy } from 'librechat-data-provider';
import type { AppConfig, PluginAuthMethods } from '@librechat/data-schemas';
import type { Request, RequestHandler, Response } from 'express';
import type { MCPServerCatalogRecoveryPolicy } from './catalog/recovery';
import type { MCPServersRegistry } from './registry/MCPServersRegistry';
import type { AuthIdentityContext } from '~/utils/identity';
import type { UpstreamTokenProvider } from './oauth/obo';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPOAuthTokens } from './oauth/types';
import type { ParsedServerConfig } from './types';
import {
  toOpenIDReauthError,
  MCPAuthenticationRejectedError,
  MCPAuthenticationRefreshError,
} from './errors';
import { setMCPOAuthCsrfCookieFromUrl } from './oauth/callback';
import { resolveMCPReinitializeConfig } from './reinitialize';
import { createAuthIdentityContext } from '~/utils/identity';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createSafeUser } from '~/utils/env';
import { getUserMCPAuthMap } from './auth';

type Principal = NonNullable<Parameters<typeof createSafeUser>[0]> & { idOnTheSource?: string };
type ReinitializeRequest = Request<{ serverName: string }> & {
  user: Principal;
  config?: AppConfig;
};

export interface MCPReinitializeDependencies {
  oauthHandlingTimeout: number;
  getOAuthFlowId: (userId: string, serverName: string) => string;
  getFlowManager: () => Pick<
    FlowStateManager<MCPOAuthTokens | null>,
    'getFlowState' | 'endCancelledFlow'
  >;
  getMCPManager: () => {
    disconnectUserConnection: (
      userId: string,
      serverName: string,
      options?: { reason?: 'lifecycle' },
    ) => Promise<void>;
    beginCatalogRefresh: (userId: string, serverName: string) => () => void;
  };
  getMCPServersRegistry: () => Pick<MCPServersRegistry, 'getServerConfig' | 'recoverServerConfig'>;
  resolveConfigServers: (
    req: ReinitializeRequest,
  ) => Promise<Record<string, ParsedServerConfig> | undefined>;
  invalidateCachedTools: (scope: {
    userId: string;
    serverName: string;
  }) => Promise<string | undefined>;
  db: Pick<PluginAuthMethods, 'findPluginAuthsByKeys'>;
  getTenantId: () => string | undefined;
  createOpenIDSessionTokenProvider: (params: {
    req: ReinitializeRequest;
    res: Response;
    user: Principal;
    identityContext: AuthIdentityContext;
    tokenPreference: 'access_token';
  }) => UpstreamTokenProvider;
  reinitMCPServer: (params: {
    user: ReturnType<typeof createSafeUser>;
    serverName: string;
    signal: AbortSignal;
    forceNew: true;
    serverConfig: ParsedServerConfig;
    configServers?: Record<string, ParsedServerConfig>;
    userMCPAuthMap?: Record<string, Record<string, string>>;
    upstreamTokenProvider: UpstreamTokenProvider;
    oboIdentityContext: AuthIdentityContext;
    recoveryPolicy?: Partial<MCPServerCatalogRecoveryPolicy>;
    mcpApps: TMCPAppsPolicy;
  }) => Promise<
    | (MCPReinitializeResponse & {
        oauthExpiresAt?: number;
        /** The server accepted the connection but gave no tool list. */
        toolListFailed?: boolean;
      })
    | undefined
  >;
}

function getMCPReinitializeOAuthTimeout(defaultTimeout: number, oauthExpiresAt?: number) {
  if (typeof oauthExpiresAt !== 'number' || !Number.isFinite(oauthExpiresAt)) {
    return defaultTimeout;
  }
  return Math.max(0, oauthExpiresAt - Date.now());
}

/** Keep the request's result independent of other replicas' local transport maps. */
export function createMCPReinitializeHandler(deps: MCPReinitializeDependencies): RequestHandler {
  const {
    oauthHandlingTimeout,
    getOAuthFlowId,
    getFlowManager,
    getMCPManager,
    getMCPServersRegistry,
    resolveConfigServers,
    invalidateCachedTools,
    db,
    getTenantId,
    createOpenIDSessionTokenProvider,
    reinitMCPServer,
  } = deps;
  return async (request, res, next) => {
    const req = request as ReinitializeRequest;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const isClosed = () => controller.signal.aborted || res.destroyed || res.writableEnded;
    res.once('close', abort);
    let releaseRefresh: (() => void) | undefined;
    try {
      if (isClosed()) return;
      const { serverName } = req.params;
      const user = createSafeUser(req.user);

      if (!user.id) {
        res.status(401).json({ error: 'User not authenticated' });
        return;
      }

      logger.info(`[MCP Reinitialize] Reinitializing server: ${serverName}`);

      const mcpManager = getMCPManager();
      const configServers = await resolveConfigServers(req);
      if (isClosed()) return;
      const registry = getMCPServersRegistry();
      let serverConfig = await registry.getServerConfig(
        serverName,
        user.id,
        configServers,
        req.user.role,
        { idOnTheSource: req.user.idOnTheSource },
      );
      if (isClosed()) return;
      if (!serverConfig) {
        res.status(404).json({
          error: `MCP server '${serverName}' not found in configuration`,
        });
        return;
      }

      /** A connection still waiting on a cancelled sign-in holds this one's turn until it ends. */
      const flows = getFlowManager();
      const signInId = getOAuthFlowId(user.id, serverName);
      const signIn = await flows.getFlowState(signInId, 'mcp_oauth');
      if (signIn) {
        await flows.endCancelledFlow(signInId, 'mcp_oauth', signIn);
      }
      if (isClosed()) return;

      /** Held until the new connection has republished its catalog, so a catalog read on this
       *  process waits for it instead of opening a connection of its own. */
      releaseRefresh = mcpManager.beginCatalogRefresh(user.id, serverName);
      let authorizationGeneration: string | undefined;
      try {
        authorizationGeneration = await invalidateCachedTools({ userId: user.id, serverName });
      } finally {
        await mcpManager.disconnectUserConnection(user.id, serverName);
      }
      if (isClosed()) return;
      logger.info(
        `[MCP Reinitialize] Disconnected existing user connection for server: ${serverName}`,
      );

      const resolution = await resolveMCPReinitializeConfig(
        {
          recoverServerConfig: (name, failed, userId) =>
            registry.recoverServerConfig(name, failed, userId, {
              isAsked: true,
              role: req.user.role,
            }),
        },
        serverName,
        serverConfig,
        user.id,
      );
      if (isClosed()) return;
      serverConfig = resolution.serverConfig ?? serverConfig;

      /** @type {Record<string, Record<string, string>> | undefined} */
      let userMCPAuthMap: Record<string, Record<string, string>> | undefined;
      if (
        serverConfig.customUserVars &&
        typeof serverConfig.customUserVars === 'object' &&
        Object.keys(serverConfig.customUserVars).length > 0
      ) {
        userMCPAuthMap = await getUserMCPAuthMap({
          userId: user.id,
          servers: [serverName],
          findPluginAuthsByKeys: db.findPluginAuthsByKeys,
          throwOnError: true,
        });
      }
      if (isClosed()) return;
      const oboIdentityContext = createAuthIdentityContext({
        user: req.user,
        tenantId: getTenantId(),
      });

      let result: Awaited<ReturnType<MCPReinitializeDependencies['reinitMCPServer']>> =
        resolution.result;
      if (!result) {
        result = await reinitMCPServer({
          signal: controller.signal,
          forceNew: true,
          user,
          serverName,
          serverConfig,
          configServers,
          userMCPAuthMap,
          upstreamTokenProvider: createOpenIDSessionTokenProvider({
            req,
            res,
            user: req.user,
            identityContext: oboIdentityContext,
            tokenPreference: 'access_token',
          }),
          oboIdentityContext,
          recoveryPolicy: req.config?.mcpSettings?.catalogRecovery,
          mcpApps: resolveMCPAppsPolicy(
            req.config?.mcpSettings?.apps,
            undefined,
            req.config?.mcpAppSandbox?.maxPersistedAppBytes,
            req.config?.mcpAppSandbox?.maxAdmissionRequestsPerMinute,
            req.config?.mcpAppSandbox?.url,
            req.config?.mcpAppSandbox?.maxActiveViews,
            req.config?.mcpAppSandbox?.maxActionPreviewChars,
            req.config?.mcpAppSandbox?.operationLimits,
          ),
        });
      }

      if (isClosed()) return;
      if (!result) {
        res.status(500).json({ error: 'Failed to reinitialize MCP server for user' });
        return;
      }

      /** Left open, the connection would keep reporting the server as connected. */
      if (result.toolListFailed) {
        await mcpManager.disconnectUserConnection(user.id, serverName, { reason: 'lifecycle' });
      }

      const {
        success,
        message,
        oauthRequired,
        oauthUrl,
        oauthExpiresAt,
        failureReason,
        missingUserVars,
        connectionDeferred,
      } = result;

      let flowId;
      if (oauthRequired) {
        flowId = getOAuthFlowId(user.id, serverName);
        setMCPOAuthCsrfCookieFromUrl(res, flowId, oauthUrl);
      }

      res.json({
        authorizationGeneration,
        configurationUpdatedAt: serverConfig.updatedAt,
        success,
        message,
        oauthUrl,
        flowId,
        oauthTimeout: oauthRequired
          ? getMCPReinitializeOAuthTimeout(oauthHandlingTimeout, oauthExpiresAt)
          : undefined,
        serverName,
        oauthRequired,
        failureReason,
        missingUserVars,
        connectionDeferred,
      });
    } catch (error) {
      if (isClosed()) return;
      if (
        error instanceof MCPAuthenticationRejectedError ||
        error instanceof MCPAuthenticationRefreshError ||
        error instanceof OpenIDReauthRequiredError
      ) {
        return next(error);
      }
      const reauthError = toOpenIDReauthError(error);
      if (reauthError) {
        return next(reauthError);
      }
      logger.error('[MCP Reinitialize] Unexpected error', getSafeErrorMetadata(error));
      res.status(500).json({ error: 'Internal server error' });
    } finally {
      releaseRefresh?.();
      res.off('close', abort);
    }
  };
}
