import { useState, useRef, useEffect } from 'react';
import { Button, MCPIcon, TooltipAnchor } from '@librechat/client';
import { PermissionBits, hasPermissions } from 'librechat-data-provider';
import type { MCPServerStatusIconProps } from '~/components/MCP/MCPServerStatusIcon';
import type { MCPServerDefinition } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import McpOAuthDialog from '~/components/MCP/McpOAuthDialog';
import { useMCPServerManager, useLocalize } from '~/hooks';
import { getStatusDotColor } from './MCPStatusBadge';
import CustomIcon from '~/components/ui/CustomIcon';
import MCPServerDialog from './MCPServerDialog';
import MCPCardActions from './MCPCardActions';
import { cn } from '~/utils';

interface MCPServerCardProps {
  server: MCPServerDefinition;
  getServerStatusIconProps: (serverName: string) => MCPServerStatusIconProps;
  canCreateEditMCPs: boolean;
  /** Opens the server's own page. Given only in the full-page workspace, where it replaces
   *  the edit dialog. */
  onOpen?: (serverName: string) => void;
}

/**
 * Compact card component for displaying an MCP server with status and actions.
 *
 * Visual design:
 * - Status shown via colored dot on icon (no separate badge - avoids redundancy)
 * - Action buttons clearly indicate available operations
 * - Consistent with MCPServerMenuItem in chat dropdown
 */
export default function MCPServerCard({
  server,
  getServerStatusIconProps,
  canCreateEditMCPs,
  onOpen,
}: MCPServerCardProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const triggerRef = useRef<HTMLDivElement>(null);
  const { initializeServer, revokeOAuthForServer, getOAuthUrl } = useMCPServerManager();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [awaitingOAuth, setAwaitingOAuth] = useState(false);

  const statusIconProps = getServerStatusIconProps(server.serverName);
  const {
    serverStatus,
    onConfigClick,
    isInitializing,
    canCancel,
    onCancel,
    hasCustomUserVars = false,
  } = statusIconProps;

  const canEditThisServer = hasPermissions(server.effectivePermissions, PermissionBits.EDIT);
  const displayName = server.config?.title || server.serverName;
  const description = server.config?.description;
  const statusDotColor = getStatusDotColor(serverStatus, isInitializing);
  const canEdit = canCreateEditMCPs && canEditThisServer;
  /** The shared flow URL is cleared when its initialization ends, so it can never be stale. */
  const sharedOAuthUrl = getOAuthUrl(server.serverName);

  useEffect(() => {
    if (!isInitializing) {
      setAwaitingOAuth(false);
    }
  }, [isInitializing]);

  /**
   * `autoOpenOAuth=false` surfaces the authorization URL in the OAuth dialog, whose Continue opens
   * it inside the tap. A tab opened after the initialize request is blocked on iOS home-screen apps.
   */
  const handleInitialize = async () => {
    /** If server has custom user vars and is not already connected, show config dialog first
     *  This ensures users can enter credentials before initialization attempts
     */
    if (hasCustomUserVars && serverStatus?.connectionState !== 'connected') {
      onConfigClick({ stopPropagation: () => {}, preventDefault: () => {} } as React.MouseEvent);
      return;
    }
    setAwaitingOAuth(false);
    const response = await initializeServer(server.serverName, false);
    if (response?.oauthRequired && response.oauthUrl) {
      setAwaitingOAuth(true);
    }
  };

  const handleRevoke = () => {
    revokeOAuthForServer(server.serverName);
  };

  const handleEditClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (onOpen) {
      onOpen(server.serverName);
      return;
    }
    setDialogOpen(true);
  };
  const tile = workspace && onOpen != null;

  // Determine status text for accessibility
  const getStatusText = () => {
    if (isInitializing) return localize('com_nav_mcp_status_initializing');
    if (!serverStatus) return localize('com_nav_mcp_status_unknown');
    const { connectionState, requiresOAuth } = serverStatus;
    if (connectionState === 'connecting') return localize('com_nav_mcp_status_connecting');
    if (serverStatus.requestScoped) return localize('com_nav_mcp_status_on_demand');
    if (connectionState === 'connected') return localize('com_nav_mcp_status_connected');
    if (connectionState === 'error') return localize('com_nav_mcp_status_error');
    if (connectionState === 'disconnected') {
      return requiresOAuth
        ? localize('com_nav_mcp_status_needs_auth')
        : localize('com_nav_mcp_status_disconnected');
    }
    return localize('com_nav_mcp_status_unknown');
  };

  const icon = (
    <div className="text-text-primary relative shrink-0">
      {server.config?.iconPath ? (
        <CustomIcon
          src={server.config.iconPath}
          className="size-8 rounded-lg object-cover"
          alt=""
        />
      ) : (
        <div className="bg-surface-tertiary text-text-secondary flex size-8 items-center justify-center rounded-lg">
          <MCPIcon className="size-5" aria-hidden="true" />
        </div>
      )}
      {/* The dot's color is the connection state; pointing at it names the state. The
          card carries the same words for screen readers, so the dot itself stays silent. */}
      <TooltipAnchor
        description={getStatusText()}
        side="top"
        render={
          <span
            className={cn(
              'pointer-events-auto absolute -inset-e-0.5 -bottom-0.5 size-3 rounded-full',
              'border-surface-primary border-2',
              statusDotColor,
              (isInitializing || serverStatus?.connectionState === 'connecting') && 'animate-pulse',
            )}
            aria-hidden="true"
          />
        }
      />
    </div>
  );

  const info = (
    <div className="min-w-0 flex-1 text-start">
      <div className="text-text-primary truncate text-sm font-medium">{displayName}</div>
      {description && <p className="text-text-secondary truncate text-xs">{description}</p>}
    </div>
  );

  const actions = (
    <div className="shrink-0">
      <MCPCardActions
        serverName={server.serverName}
        serverStatus={serverStatus}
        isInitializing={isInitializing}
        canCancel={canCancel}
        hasCustomUserVars={hasCustomUserVars}
        canEdit={canEdit && !tile}
        editButtonRef={triggerRef}
        onEditClick={handleEditClick}
        onConfigClick={onConfigClick}
        onInitialize={handleInitialize}
        onCancel={onCancel}
        onRevoke={handleRevoke}
        pinned={tile}
      />
    </div>
  );

  const status = <span className="sr-only">{getStatusText()}</span>;

  return (
    <>
      {tile ? (
        /* A tile in the workspace grid. The open button covers the whole card, so the hover
           fill is the tile's own shape; the body draws above it without taking the pointer,
           and the connection actions sit above both as their own targets. */
        <div className="border-border-light relative flex min-h-16 items-center gap-3 rounded-2xl border px-3.5 py-3">
          {canEdit && (
            <Button
              type="button"
              variant="card"
              className="absolute inset-0 h-full w-full"
              aria-label={localize('com_ui_edit_mcp_server_name', { 0: displayName })}
              onClick={handleEditClick}
            />
          )}
          <div className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-3">
            {icon}
            {info}
            {status}
          </div>
          <div className="relative">{actions}</div>
        </div>
      ) : (
        <div
          className={cn(
            'group flex items-center gap-3 rounded-lg px-3 py-2.5',
            /** Flat row, not a card: the hover fill is the only affordance a list needs. */
            'hover:bg-surface-active-alt bg-transparent',
          )}
        >
          {icon}
          {info}
          <span className="sr-only">{getStatusText()}</span>
          {actions}
        </div>
      )}

      {/* Edit Dialog - separate from card */}
      {canEdit && !tile && (
        <MCPServerDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          triggerRef={triggerRef}
          server={server}
        />
      )}
      <McpOAuthDialog
        open={awaitingOAuth && isInitializing && sharedOAuthUrl != null}
        onOpenChange={(open) => {
          if (!open) {
            setAwaitingOAuth(false);
          }
        }}
        serverName={server.serverName}
        oauthUrl={sharedOAuthUrl ?? ''}
        iconUrl={server.config?.iconPath}
      />
    </>
  );
}
