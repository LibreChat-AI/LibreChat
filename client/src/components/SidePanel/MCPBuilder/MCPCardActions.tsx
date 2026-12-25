import { useState, useRef } from 'react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { KeyRound, Pencil, PlugZap, RefreshCw, Unlink, X } from 'lucide-react';
import type { MCPServerStatus } from 'librechat-data-provider';
import type { MCPConnectionView } from '~/hooks/MCP/connection';
import type { MenuItemProps } from '~/common/menus';
import { getMCPControlState } from '~/components/MCP/mcpServerUtils';
import { cn, rowActionClasses, rowActionSlotClasses } from '~/utils';
import { useMCPTitleMap } from '~/hooks/MCP/useMCPIconMap';
import { Actions } from '~/components/Workspace/Page/More';
import Revoke from '~/components/MCP/Revoke';
import { useLocalize } from '~/hooks';

interface MCPCardActionsProps {
  serverName: string;
  serverStatus?: MCPServerStatus;
  view?: MCPConnectionView;
  isInitializing: boolean;
  canCancel: boolean;
  hasCustomUserVars: boolean;
  canEdit: boolean;
  editButtonRef?: React.RefObject<HTMLButtonElement>;
  onEditClick: (e: React.MouseEvent) => void;
  onConfigClick: (e: React.MouseEvent) => void;
  onInitialize: () => void;
  onCancel: (e: React.MouseEvent) => void;
  onRevoke?: () => void;
  /** Keep the actions shown and their width held, as on a workspace tile, where a reveal on
   *  hover would push the status beside them and the tile has room to spare. */
  pinned?: boolean;
}

/**
 * The actions on an MCP server row.
 *
 * One icon, one meaning, and the meaning is the noun the action acts on rather
 * than a generic verb:
 * - Pencil: the server definition (Settings panel only)
 * - KeyRound: the credentials this server asks each user for, which is also what
 *   marks a server as needing authentication
 * - PlugZap: the connection, made
 * - Unlink: the account grant, given up. Disconnecting drops the link between
 *   this user and the provider, NOT the server, which is what a trash can
 *   said here before and what it stays reserved for. A broken link rather than a
 *   pulled plug, because the grant and the transport are different things: dropping
 *   one does not close the other
 * - RefreshCw: reconnecting a server that is already connected
 * - Spinner, with X on hover: a connection in flight, and cancelling it
 */
export default function MCPCardActions({
  serverName,
  serverStatus,
  view,
  isInitializing,
  canCancel,
  hasCustomUserVars,
  canEdit,
  editButtonRef,
  onEditClick,
  onConfigClick,
  onInitialize,
  onCancel,
  onRevoke,
  pinned = false,
}: MCPCardActionsProps) {
  const localize = useLocalize();
  const title = useMCPTitleMap().get(serverName) ?? serverName;
  const [revoking, setRevoking] = useState(false);
  const revokeRef = useRef<HTMLButtonElement>(null);
  const configRef = useRef<HTMLButtonElement>(null);

  const connectionState = getMCPControlState(serverStatus, view);
  const requestScoped = view?.requestScoped ?? serverStatus?.requestScoped;
  const isConnected = connectionState === 'connected';
  const isConnecting = connectionState === 'connecting';
  const isDisconnected = connectionState === 'disconnected';
  const isError = connectionState === 'error';

  /** A run in flight is a state of the row, not an action waiting to be found:
   *  the spinner and the cancel that replaces it stay put without a hover. */
  const loadingClass = rowActionClasses({ visible: true });

  // Loading state - show spinner (with cancel option)
  if (isInitializing || isConnecting) {
    return (
      <div className={rowActionSlotClasses({ open: true })}>
        {/* Edit button stays visible during loading */}
        {canEdit && (
          <TooltipAnchor
            description={localize('com_ui_edit')}
            side="top"
            render={
              <Button
                type="button"
                variant="row-action"
                size="icon-xs"
                aria-label={localize('com_ui_edit')}
                ref={editButtonRef}
                onClick={onEditClick}
              >
                <Pencil className="text-text-secondary size-4" aria-hidden="true" />
              </Button>
            }
          />
        )}

        {/* Spinner with cancel on hover */}
        {canCancel ? (
          <TooltipAnchor
            description={localize('com_ui_cancel')}
            side="top"
            render={
              <Button
                type="button"
                variant="row-action"
                size="icon-xs"
                className="group/cancel"
                aria-label={localize('com_ui_cancel')}
                onClick={onCancel}
              >
                <div className="relative size-4">
                  {/* The fade belongs to the wrapper: the spinner's own opacity is the
                      primitive's, and so is the cancel cross's to the icon. */}
                  <span className="text-text-secondary absolute inset-0 flex items-center justify-center group-hover/cancel:opacity-0">
                    <Spinner className="size-4" />
                  </span>
                  <X className="text-text-destructive absolute inset-0 size-4 opacity-0 group-hover/cancel:opacity-100" />
                </div>
              </Button>
            }
          />
        ) : (
          <div className={cn(loadingClass, 'cursor-default hover:bg-transparent')}>
            <Spinner
              className="size-4"
              aria-label={localize('com_nav_mcp_status_connecting', { 0: title })}
            />
          </div>
        )}
      </div>
    );
  }

  const items: (MenuItemProps & { label: string })[] = [];
  if (canEdit) {
    items.push({
      label: localize('com_ui_edit'),
      icon: <Pencil className="size-4" aria-hidden="true" />,
      onClick: onEditClick,
      hideOnClick: false,
      ref: editButtonRef,
      ariaHasPopup: 'dialog',
    });
  }
  if ((isDisconnected || isError) && !requestScoped) {
    items.push({
      label: localize('com_nav_mcp_connect'),
      icon: <PlugZap className="size-4" aria-hidden="true" />,
      onClick: onInitialize,
    });
  }
  // Credentials must stay reachable even when a rejected value prevents connection.
  if (hasCustomUserVars) {
    items.push({
      label: localize('com_ui_configure'),
      icon: <KeyRound className="size-4" aria-hidden="true" />,
      onClick: onConfigClick,
      hideOnClick: false,
      ref: configRef,
      ariaHasPopup: 'dialog',
    });
  }
  if (isConnected && !requestScoped) {
    items.push({
      label: localize('com_nav_mcp_reconnect'),
      icon: <RefreshCw className="size-4" aria-hidden="true" />,
      onClick: onInitialize,
    });
  }
  const revoke = serverStatus?.requiresOAuth ? onRevoke : undefined;
  if (revoke) {
    items.push({
      label: localize(isConnected ? 'com_ui_disconnect' : 'com_ui_mcp_remove_sign_in'),
      icon: <Unlink className="text-text-destructive size-4" aria-hidden="true" />,
      onClick: () => setRevoking(true),
      hideOnClick: false,
      ref: revokeRef,
      ariaHasPopup: 'dialog',
    });
  }

  return (
    <>
      {pinned ? (
        <div className={rowActionSlotClasses({ open: true })}>
          {items.map((item) => (
            <TooltipAnchor
              key={item.label}
              description={item.label}
              side="top"
              render={
                <Button
                  type="button"
                  ref={item.ref}
                  variant="ghost"
                  size="icon-xs"
                  aria-label={item.label}
                  onClick={item.onClick}
                >
                  {item.icon}
                </Button>
              }
            />
          ))}
        </div>
      ) : (
        <Actions row items={items} />
      )}
      {revoke && (
        <Revoke
          serverName={serverName}
          connected={isConnected}
          onConfirm={revoke}
          open={revoking}
          onOpenChange={setRevoking}
          triggerRef={revokeRef}
        />
      )}
    </>
  );
}
