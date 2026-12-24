import React, { useMemo } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { useLocalize, useMCPServerManager } from '~/hooks';
import { useMCPRefresh } from '~/hooks/MCP/useMCPRefresh';
import { getMCPControlState } from './mcpServerUtils';
import Revoke from '~/components/MCP/Revoke';

interface ServerInitializationSectionProps {
  sidePanel?: boolean;
  serverName: string;
  requiresOAuth: boolean;
  hasCustomUserVars?: boolean;
  conversationId?: string | null;
  storageContextKey?: string;
}

export default function ServerInitializationSection({
  serverName,
  requiresOAuth,
  conversationId,
  storageContextKey,
  sidePanel = false,
  hasCustomUserVars = false,
}: ServerInitializationSectionProps) {
  const localize = useLocalize();

  const {
    getOAuthUrl,
    isCancellable,
    isInitializing,
    cancelOAuthFlow,
    initializeServer,
    availableMCPServers,
    availableMCPServersMap,
    connectionStatus,
    connectionViews,
    revokeOAuthForServer,
  } = useMCPServerManager({
    conversationId,
    storageContextKey,
    observeToolAuthorization: true,
  });

  useMCPRefresh({ enabled: availableMCPServers.length > 0 });

  const serverStatus = connectionStatus?.[serverName];
  const view = connectionViews?.[serverName];
  const isConnected = getMCPControlState(serverStatus, view) === 'connected';
  const hasPendingOAuth =
    requiresOAuth &&
    serverStatus?.requiresOAuth === true &&
    serverStatus.connectionState === 'connecting';
  const canCancel = isCancellable(serverName) || hasPendingOAuth;
  const isServerInitializing = isInitializing(serverName);
  const serverOAuthUrl = getOAuthUrl(serverName);
  const displayName = availableMCPServersMap?.[serverName]?.title?.trim() || serverName;
  const oauthHost = useMemo(() => {
    if (!serverOAuthUrl) {
      return '';
    }
    try {
      return new URL(serverOAuthUrl).hostname;
    } catch {
      return '';
    }
  }, [serverOAuthUrl]);

  const requestScoped =
    serverStatus?.requestScoped === true ||
    availableMCPServersMap?.[serverName]?.requestScoped === true;
  const shouldShowReinit = isConnected && !requestScoped && (requiresOAuth || hasCustomUserVars);
  /** Saving custom variables makes an on-demand server ready, but it still
   * needs one explicit initialization attempt so callers waiting to attach the
   * runtime wildcard observe `connectionDeferred`. */
  const canDeferRequestScopedConnection =
    requestScoped && hasCustomUserVars && serverStatus?.configurationState === 'configured';
  const shouldShowInit =
    !isConnected &&
    (!requestScoped || canDeferRequestScopedConnection) &&
    !serverOAuthUrl &&
    !hasPendingOAuth;
  const shouldShowRevoke = requiresOAuth && revokeOAuthForServer != null;

  if (!shouldShowReinit && !shouldShowInit && !shouldShowRevoke && !serverOAuthUrl) {
    if (!hasPendingOAuth) {
      return null;
    }

    return (
      <Button
        onClick={() => cancelOAuthFlow(serverName)}
        disabled={!canCancel}
        variant="outline"
        size={sidePanel ? 'sm' : 'default'}
        className="w-full"
      >
        {localize('com_ui_cancel')}
      </Button>
    );
  }

  if (serverOAuthUrl) {
    return (
      <>
        <div className="flex items-center gap-2">
          <Button
            onClick={() => cancelOAuthFlow(serverName)}
            disabled={!canCancel}
            variant="outline"
          >
            {localize('com_ui_cancel')}
          </Button>
          <TooltipAnchor
            description={oauthHost}
            side="top"
            enabled={Boolean(oauthHost && oauthHost !== displayName)}
            render={
              <Button
                asChild
                variant="submit"
                className="h-auto min-h-10 min-w-0 flex-1 text-center whitespace-normal"
              >
                {/* A real anchor navigates with genuine user activation everywhere; a scripted
                   click() carries no user activation in WebKit and reaches Electron shells as a
                   window-open request nothing may handle. See #18252. */}
                <a href={serverOAuthUrl} target="_blank" rel="noopener noreferrer">
                  {localize('com_ui_sign_in_to_domain', { 0: displayName })}
                </a>
              </Button>
            }
          />
        </div>
      </>
    );
  }

  // Unified button rendering
  const isReinit = shouldShowReinit;
  const buttonVariant = isReinit ? undefined : 'default';

  let buttonText = '';
  if (isServerInitializing) {
    buttonText = localize('com_ui_loading');
  } else if (isReinit) {
    buttonText = localize('com_ui_reinitialize');
  } else if (requiresOAuth) {
    buttonText = localize('com_ui_sign_in_to_domain', { 0: displayName });
  } else {
    buttonText = localize('com_ui_mcp_initialize');
  }

  const icon = isServerInitializing ? (
    <Spinner className="h-4 w-4" />
  ) : (
    <RefreshCw className="h-4 w-4" aria-hidden="true" />
  );

  return (
    <div className="flex items-center gap-2">
      {shouldShowRevoke && (
        <Revoke
          serverName={serverName}
          kind="oauth"
          onConfirm={() => revokeOAuthForServer?.(serverName)}
        >
          <Button size="sm" variant="destructive-soft" aria-label={localize('com_ui_revoke')}>
            <Trash2 className="size-theme-icon" />
            {localize('com_ui_revoke')}
          </Button>
        </Revoke>
      )}
      {/* A sign-in begun elsewhere, whose address is not known here, keeps a new one from starting. */}
      {hasPendingOAuth && (
        <Button
          variant="outline"
          onClick={() => cancelOAuthFlow(serverName)}
          size={sidePanel ? 'sm' : 'default'}
          className="min-w-0 flex-1"
        >
          {localize('com_ui_cancel')}
        </Button>
      )}
      {(shouldShowReinit || shouldShowInit) && (
        <Button
          variant={buttonVariant}
          onClick={() => initializeServer(serverName, false)}
          disabled={isServerInitializing}
          size={sidePanel ? 'sm' : 'default'}
          className={
            sidePanel
              ? 'h-auto min-h-8 min-w-0 flex-1 text-center whitespace-normal'
              : 'h-auto min-h-10 min-w-0 flex-1 text-center whitespace-normal'
          }
        >
          {icon}
          {buttonText}
        </Button>
      )}
    </div>
  );
}
