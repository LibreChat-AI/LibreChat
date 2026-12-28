import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { PermissionBits, hasPermissions } from 'librechat-data-provider';
import { Button, CustomIcon, SectionIcons, TooltipAnchor } from '@librechat/client';
import type { MCPServerStatusIconProps } from '~/components/MCP/MCPServerStatusIcon';
import type { MCPServerDefinition } from '~/hooks';
import {
  isTextTruncated,
  getMCPControlState,
  getMCPDisplayStatus,
  getMCPStatusColor,
  getMCPStatusLabelKey,
} from '~/components/MCP/mcpServerUtils';
import { useWorkspace } from '~/components/Workspace/presentation';
import MCPServerContact from '~/components/MCP/MCPServerContact';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { useMCPServerManager, useLocalize } from '~/hooks';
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
 */
export default function MCPServerCard({
  server,
  getServerStatusIconProps,
  canCreateEditMCPs,
  onOpen,
}: MCPServerCardProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const descriptionRef = useRef<HTMLParagraphElement>(null);
  const { initializeServer, disconnectServer } = useMCPServerManager();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [awaitingOAuth, setAwaitingOAuth] = useState(false);
  const [isDescriptionTruncated, setIsDescriptionTruncated] = useState(false);

  const statusIconProps = getServerStatusIconProps(server.serverName);
  const {
    serverStatus,
    view,
    onConfigClick,
    isInitializing,
    canCancel,
    onCancel,
    hasCustomUserVars = false,
  } = statusIconProps;

  const canEditThisServer = hasPermissions(server.effectivePermissions, PermissionBits.EDIT);
  const displayName = server.config?.title?.trim() || server.serverName;
  const description = server.config?.description?.trim() || undefined;
  const displayStatus = getMCPDisplayStatus(serverStatus, view);
  const statusDotColor = getMCPStatusColor(displayStatus, isInitializing, canCancel);
  const connected = getMCPControlState(serverStatus, view) === 'connected';
  const canEdit = canCreateEditMCPs && canEditThisServer;

  /** The dialog was opened to sign in, so it closes with that. A failed one stays and says why. */
  useEffect(() => {
    if (!isInitializing && connected) {
      setAwaitingOAuth(false);
    }
  }, [isInitializing, connected]);

  useLayoutEffect(() => {
    const element = descriptionRef.current;
    if (!element || !description) {
      setIsDescriptionTruncated(false);
      return;
    }
    const update = () => {
      setIsDescriptionTruncated(isTextTruncated(element));
    };
    update();

    let cancelled = false;
    document.fonts?.ready?.then(() => {
      if (!cancelled) {
        update();
      }
    });

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        cancelled = true;
      };
    }

    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [description]);

  /**
   * `autoOpenOAuth=false` shows the authorization URL in the server's dialog, whose link opens
   * it inside the tap. A tab opened after the initialize request is blocked on iOS home-screen apps.
   */
  const handleInitialize = async () => {
    /** If server has custom user vars and is not already connected, show config dialog first
     *  This ensures users can enter credentials before initialization attempts
     */
    if (hasCustomUserVars && serverStatus?.configurationState !== 'configured' && !connected) {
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
    void disconnectServer(server.serverName, connected ? 'disconnect' : 'remove');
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

  const statusLabelKey = getMCPStatusLabelKey(serverStatus, isInitializing, view, canCancel);
  /** An unobserved server has no state to name, so its dot and its card stay unlabeled. */
  const statusText = statusLabelKey ? localize(statusLabelKey) : undefined;

  const dotClassName = cn(
    'pointer-events-auto absolute -inset-e-0.5 -bottom-0.5 size-3 rounded-full',
    'border-surface-primary border-2',
    statusDotColor,
    (isInitializing || serverStatus?.connectionState === 'connecting') && 'animate-pulse',
  );
  /** A tile's mark is as large as on the other pages of the workspace. */
  const markClassName = tile ? 'size-10 rounded-xl' : 'size-8 rounded-lg';
  const icon = (
    <div className="text-text-primary relative shrink-0">
      {server.config?.iconPath ? (
        <span className={cn('block overflow-hidden', markClassName)}>
          <CustomIcon src={server.config.iconPath} className="size-full object-cover" alt="" />
        </span>
      ) : (
        <div
          className={cn(
            'bg-surface-tertiary text-text-secondary flex items-center justify-center',
            markClassName,
          )}
        >
          <SectionIcons.mcp className="size-5" aria-hidden="true" />
        </div>
      )}
      {/* The dot's color is the connection state; pointing at it names the state. The
          card carries the same words for screen readers, so the dot itself stays silent. */}
      {statusText != null ? (
        <TooltipAnchor
          description={statusText}
          side="top"
          render={<span className={dotClassName} aria-hidden="true" />}
        />
      ) : (
        <span className={dotClassName} aria-hidden="true" />
      )}
    </div>
  );

  const info = (
    <div className="min-w-0 flex-1 text-start">
      <div className="text-text-primary truncate text-sm font-medium">{displayName}</div>
      {description && (
        <TooltipAnchor
          description={description}
          side="bottom"
          role={isDescriptionTruncated ? 'note' : undefined}
          focusable={isDescriptionTruncated}
          tabIndex={isDescriptionTruncated ? 0 : undefined}
          showOnHover={isDescriptionTruncated}
          onClick={isDescriptionTruncated && tile && canEdit ? handleEditClick : undefined}
          className={cn(
            isDescriptionTruncated && tile && 'pointer-events-auto',
            isDescriptionTruncated && tile && canEdit ? 'cursor-pointer' : 'cursor-default',
          )}
          render={
            <p
              ref={descriptionRef}
              data-mcp-description={isDescriptionTruncated ? '' : undefined}
              className={cn(
                'text-text-secondary text-xs max-sm:line-clamp-2 sm:truncate',
                tile && 'mt-1 leading-relaxed',
              )}
            >
              {description}
            </p>
          }
        />
      )}
      <MCPServerContact server={server} className="text-xs [&_a]:pointer-events-auto" />
    </div>
  );

  const actions = (
    <div className="shrink-0">
      <MCPCardActions
        serverName={server.serverName}
        serverStatus={serverStatus}
        view={view}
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

  const status = statusText != null && <span className="sr-only">{statusText}</span>;
  /** Names the server and its state as one group, so it can be found and announced whole. */
  const label = statusText != null ? `${displayName} - ${statusText}` : displayName;

  return (
    <>
      {tile ? (
        /* A tile in the workspace grid. The open button covers the whole card, so the hover
           fill is the tile's own shape; the body draws above it without taking the pointer,
           and the connection actions sit above both as their own targets. */
        <div
          role="group"
          aria-label={label}
          className={cn(
            /** As tall as with a description: two lines of it on a phone, one from `sm` up. */
            'border-border-light relative flex min-h-22.25 items-center gap-3 rounded-2xl border px-3.5 py-3 sm:min-h-17.5',
            canEdit && 'has-[[data-mcp-description]:hover]:bg-surface-hover',
          )}
        >
          {canEdit && (
            <Button
              type="button"
              variant="card"
              className="absolute inset-0 h-full w-full"
              aria-label={localize('com_ui_edit_mcp_server_name', { 0: displayName })}
              onClick={handleEditClick}
            />
          )}
          <div className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-3 max-sm:items-start max-sm:self-start">
            {icon}
            {info}
            {status}
          </div>
          <div className="relative">{actions}</div>
        </div>
      ) : (
        <div
          role="group"
          aria-label={label}
          className={cn(
            'group flex items-center gap-3 rounded-lg px-3 py-2.5',
            /** Flat row, not a card: the hover fill is the only affordance a list needs. */
            'hover:bg-surface-active-alt bg-transparent',
          )}
        >
          {icon}
          {info}
          {status}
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
      <MCPConfigDialog
        serverName={server.serverName}
        isOpen={awaitingOAuth}
        onOpenChange={setAwaitingOAuth}
        onCancel={() => setAwaitingOAuth(false)}
      />
    </>
  );
}
