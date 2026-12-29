import { logger, getTenantId, tenantStorage } from '@librechat/data-schemas';
import type { MCPOptions } from 'librechat-data-provider';
import type { Request, RequestHandler } from 'express';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from './types';
import type { claimMCPOAuthCallback } from './callback';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPOAuthTargetDeps } from './target';
import type { ServerRequest } from '~/types/http';
import type { MCPOAuthHandler } from './handler';
import { getSafeOAuthErrorCode, normalizeOAuthErrorCode } from './errors';
import { PENDING_STALE_MS, isFlowCancelled } from '~/flow/manager';
import { IssuerError, getIssuerPolicy } from './issuer';
import { getSafeErrorMetadata } from '~/utils/errors';
import { setMCPOAuthCsrfCookie } from './callback';
import { getMCPServerGeneration } from './cleanup';
import { resolveMCPOAuthTarget } from './target';
import { getBasePath } from '~/utils/path';

type OAuthParams = { serverName: string };
type AuthenticatedOAuthRequest = Request<OAuthParams> & {
  user: NonNullable<ServerRequest['user']>;
};

type OAuthFlowManager = FlowStateManager<MCPOAuthTokens>;
interface BindDependencies {
  getFlowManager: () => OAuthFlowManager;
  getOAuthFlowId: (userId: string, serverName: string) => string;
}

interface InitiateDependencies extends BindDependencies {
  oauth: Pick<typeof MCPOAuthHandler, 'initiateOAuthFlow' | 'initializeAttempt'>;
  getOAuthTargetDeps: () => MCPOAuthTargetDeps & {
    registry: Pick<MCPServersRegistry, 'getServerConfig' | 'resolveAllowlists'>;
  };
}

type InitiateMetadata = Partial<MCPOAuthFlowMetadata> & { oauth?: MCPOptions['oauth'] };

export function createMCPOAuthInitiateHandler(
  deps: InitiateDependencies,
): RequestHandler<OAuthParams> {
  const { getFlowManager, getOAuthFlowId, getOAuthTargetDeps, oauth } = deps;
  return async (req, res) => {
    try {
      const { serverName } = req.params;
      const { userId, flowId } = req.query;
      const user = (req as AuthenticatedOAuthRequest).user;

      // Verify the userId matches the authenticated user
      if (typeof userId !== 'string' || userId !== user.id) {
        res.status(403).json({ error: 'User mismatch' });
        return;
      }

      const expectedFlowId = getOAuthFlowId(user.id, serverName);
      if (typeof flowId !== 'string' || flowId !== expectedFlowId) {
        logger.error('[MCP OAuth] Invalid flow ID for initiate request', {
          serverName,
          userId,
          flowId,
          expectedFlowId,
        });
        res.status(403).json({ error: 'Flow mismatch' });
        return;
      }

      logger.debug('[MCP OAuth] Initiate request', { serverName, userId, flowId });

      const flowManager = getFlowManager();

      /** Flow state to retrieve OAuth config */
      const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');
      if (!flowState) {
        logger.error('[MCP OAuth] Flow state not found', { flowId });
        res.status(404).json({ error: 'Flow not found' });
        return;
      }

      const metadata = flowState.metadata as InitiateMetadata | undefined;
      const {
        authorizationUrl: storedAuthorizationUrl,
        serverName: flowServerName,
        userId: flowUserId,
        serverUrl,
        oauth: oauthConfig,
      } = metadata ?? {};

      if (flowUserId && flowUserId !== user.id) {
        logger.error('[MCP OAuth] Flow user mismatch', { flowId, userId, flowUserId });
        res.status(403).json({ error: 'User mismatch' });
        return;
      }

      if (flowServerName && flowServerName !== serverName) {
        logger.error('[MCP OAuth] Flow server mismatch', { flowId, serverName, flowServerName });
        res.status(400).json({ error: 'Invalid flow state' });
        return;
      }

      const pendingAge = flowState.createdAt ? Date.now() - flowState.createdAt : Infinity;
      const isFreshPendingFlow =
        flowState.status === 'PENDING' &&
        pendingAge < PENDING_STALE_MS &&
        !isFlowCancelled(flowState);
      if (!isFreshPendingFlow) {
        logger.error('[MCP OAuth] Flow is not active for initiation', {
          flowId,
          status: flowState.status,
          pendingAge,
        });
        res.status(400).json({ error: 'Invalid flow state' });
        return;
      }

      const targetDeps = getOAuthTargetDeps();
      const target = await resolveMCPOAuthTarget(
        {
          serverName,
          flow: metadata ?? {},
          principal: { userId: user.id, role: user.role, idOnTheSource: user.idOnTheSource },
        },
        targetDeps,
      );
      if (!target.ok) {
        logger.warn('[MCP OAuth] Refusing initiation for a server the user cannot use', {
          flowId,
          serverName,
          reason: target.error.code,
        });
        if (target.error.code === 'server_not_found') {
          res.status(404).json({ error: 'MCP server not found' });
        } else {
          res.status(400).json({ error: 'Invalid flow state' });
        }
        return;
      }

      if (typeof storedAuthorizationUrl === 'string' && storedAuthorizationUrl.length > 0) {
        logger.debug('[MCP OAuth] Reusing stored authorization URL', {
          serverName,
          userId,
          flowId,
        });
        setMCPOAuthCsrfCookie(res, flowId, metadata?.state);
        return res.redirect(storedAuthorizationUrl);
      }

      if (!serverUrl || !oauthConfig) {
        logger.error('[MCP OAuth] Missing server URL or OAuth config in flow state');
        res.status(400).json({ error: 'Invalid flow state' });
        return;
      }

      const { allowedDomains, allowedAddresses } = await targetDeps.registry.resolveAllowlists({
        userId,
        role: user.role,
      });
      const tenantId = getTenantId();
      const {
        authorizationUrl,
        flowId: oauthFlowId,
        flowMetadata,
      } = await oauth.initiateOAuthFlow(
        serverName,
        serverUrl,
        userId,
        target.value.oauthHeaders,
        oauthConfig,
        allowedDomains,
        undefined,
        allowedAddresses,
        tenantId,
        target.value.proxy,
        false,
        getIssuerPolicy(target.value.config),
      );

      logger.debug('[MCP OAuth] OAuth flow initiated', { oauthFlowId });

      const metadataWithUrl = {
        ...flowMetadata,
        authorizationUrl,
        tenantId,
        serverGeneration: getMCPServerGeneration(target.value.config),
      };
      if (!(await oauth.initializeAttempt(oauthFlowId, metadataWithUrl, flowState, flowManager))) {
        res.status(409).json({ error: 'OAuth flow changed' });
        return;
      }
      setMCPOAuthCsrfCookie(res, oauthFlowId, flowMetadata.state);
      res.redirect(authorizationUrl);
    } catch (error) {
      logger.error('[MCP OAuth] Failed to initiate OAuth', getSafeErrorMetadata(error));
      res.status(500).json({ error: 'Failed to initiate OAuth' });
    }
  };
}

type CompleteOAuthFlow = typeof MCPOAuthHandler.completeOAuthFlow;
interface CallbackCompletion {
  serverName: string;
  flowId: string;
  flowState: MCPOAuthFlowMetadata;
  flowManager: OAuthFlowManager;
  completeOAuthFlow: (
    oauthHeaders: Parameters<CompleteOAuthFlow>[3],
    persistBeforeComplete: Parameters<CompleteOAuthFlow>[4],
    rollbackPersistedTokens: Parameters<CompleteOAuthFlow>[5],
    proxy: Parameters<CompleteOAuthFlow>[7],
  ) => ReturnType<CompleteOAuthFlow>;
}

interface CallbackDependencies {
  getFlowManager: () => OAuthFlowManager;
  oauth: Pick<
    typeof MCPOAuthHandler,
    'parseFlowId' | 'resolveCallbackLocator' | 'retireCallbackLocator' | 'completeOAuthFlow'
  >;
  claimCallback: typeof claimMCPOAuthCallback;
  /** Resolves to the server it completed, whose title the success page shows. */
  completeAuthorization: (context: CallbackCompletion) => Promise<Pick<MCPOptions, 'title'> | void>;
}

export function createMCPOAuthCallbackHandler(
  deps: CallbackDependencies,
): RequestHandler<OAuthParams> {
  const { getFlowManager, oauth, claimCallback, completeAuthorization } = deps;
  return async (req, res) => {
    const basePath = getBasePath();
    const { serverName } = req.params;
    const safeServerName = serverName.replace(/[\r\n]+/g, ' ');
    try {
      const { code, state, iss, error: oauthError } = req.query;

      logger.debug('[MCP OAuth] Callback received', {
        serverName,
        code: code ? 'present' : 'missing',
        hasState: !!state,
        hasError: !!oauthError,
      });

      const hasProviderError = oauthError !== undefined && oauthError !== '';
      const providerError = hasProviderError
        ? (normalizeOAuthErrorCode(oauthError) ?? 'unknown_error')
        : null;
      const authorizationCode = !hasProviderError && typeof code === 'string' ? code : '';

      if (providerError === null && !authorizationCode) {
        return res.redirect(`${basePath}/oauth/error?error=missing_code`);
      }
      if (providerError !== null) {
        logger.error(`[MCP OAuth] OAuth error received for ${safeServerName}: ${providerError}`, {
          serverName: safeServerName,
          error: providerError,
        });
      }
      if (typeof state !== 'string' || !state) {
        return res.redirect(
          `${basePath}/oauth/error?error=${encodeURIComponent(providerError ?? 'missing_state')}`,
        );
      }

      const flowManager = getFlowManager();
      const callback = await claimCallback(req, serverName, state, flowManager, oauth);
      if (providerError !== null) {
        if (callback.status === 'claimed') {
          /** A claim refuses later cancels, so one on the record was made before this answer. */
          const flow = await flowManager.getFlowState(callback.flowId, 'mcp_oauth');
          await flowManager.failFlowIfCurrent(
            callback.flowId,
            'mcp_oauth',
            callback.attempt.createdAt,
            callback.attempt.state,
            flow?.cancel?.error ?? providerError,
          );
        }
        return res.redirect(`${basePath}/oauth/error?error=${encodeURIComponent(providerError)}`);
      }
      const redirectUrl = `${basePath}/oauth/success?serverName=${encodeURIComponent(serverName)}`;
      if (callback.status !== 'claimed') {
        return res.redirect(
          callback.status === 'completed'
            ? redirectUrl
            : `${basePath}/oauth/error?error=${callback.status}`,
        );
      }

      const { flowId, metadata: flowState, attempt } = callback;
      // The provider redirect may arrive without the authenticated tenant's SameSite cookies.
      const complete = () =>
        completeAuthorization({
          serverName,
          flowId,
          flowState,
          flowManager,
          completeOAuthFlow: (
            oauthHeaders,
            persistBeforeComplete,
            rollbackPersistedTokens,
            proxy,
          ) =>
            oauth.completeOAuthFlow(
              flowId,
              authorizationCode,
              flowManager,
              oauthHeaders,
              persistBeforeComplete,
              rollbackPersistedTokens,
              attempt,
              proxy,
              /** Given twice it is no issuer, so it cannot match one. */
              iss === undefined || typeof iss === 'string' ? iss : '',
            ),
        });
      let server: Awaited<ReturnType<typeof complete>>;
      try {
        if (flowState.tenantId && !getTenantId()) {
          server = await tenantStorage.run({ tenantId: flowState.tenantId }, complete);
        } else {
          server = await complete();
        }
      } catch (error) {
        await flowManager.failFlowIfCurrent(
          flowId,
          'mcp_oauth',
          attempt.createdAt,
          attempt.state,
          getSafeOAuthErrorCode(error) ?? 'OAuth callback failed',
        );
        throw error;
      }

      const title = server?.title?.trim();
      /** `URLSearchParams` rather than `encodeURIComponent`, which throws on a lone surrogate. */
      res.redirect(title ? `${redirectUrl}&${new URLSearchParams({ title })}` : redirectUrl);
    } catch (error) {
      const errorCode = getSafeOAuthErrorCode(error);
      const isRefused = error instanceof IssuerError;
      const safeCode = isRefused ? error.code : (errorCode ?? 'callback_failed');
      logger.error(`[MCP OAuth] OAuth callback error for ${safeServerName}: ${safeCode}`, {
        ...getSafeErrorMetadata(error),
        serverName: safeServerName,
        error: safeCode,
      });
      const failure = new URLSearchParams({ error: safeCode, ...(isRefused && { serverName }) });
      res.redirect(`${basePath}/oauth/error?${failure}`);
    }
  };
}

export function createMCPOAuthBindHandler(deps: BindDependencies): RequestHandler<OAuthParams> {
  const { getFlowManager, getOAuthFlowId } = deps;
  return async (req, res) => {
    try {
      const { serverName } = req.params;
      const user = (req as Partial<AuthenticatedOAuthRequest>).user;

      if (!user?.id) {
        res.status(401).json({ error: 'User not authenticated' });
        return;
      }

      const flowId = getOAuthFlowId(user.id, serverName);
      const flow = await getFlowManager().getFlowState(flowId, 'mcp_oauth');
      setMCPOAuthCsrfCookie(res, flowId, flow?.metadata?.state);
      res.json({ success: true });
    } catch (error) {
      logger.error('[MCP OAuth] Failed to set CSRF binding cookie', getSafeErrorMetadata(error));
      res.status(500).json({ error: 'Failed to bind OAuth flow' });
    }
  };
}
