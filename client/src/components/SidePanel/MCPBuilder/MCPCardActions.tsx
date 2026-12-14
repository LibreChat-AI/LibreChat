import React from 'react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { KeyRound, Pencil, PlugZap, RefreshCw, Unlink, X } from 'lucide-react';
import type { MCPServerStatus } from 'librechat-data-provider';
import type { MCPConnectionView } from '~/hooks/MCP/connection';
import { getMCPControlState } from '~/components/MCP/mcpServerUtils';
import { cn, rowActionClasses, rowActionSlotClasses } from '~/utils';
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
  editButtonRef?: React.RefObject<HTMLDivElement>;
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
 * - Unlink: the account grant, given up. Revoking is dropping the link between
 *   this user and the provider, NOT deleting the server, which is what a trash can
 *   said here before and what it stays reserved for. A broken link rather than a
 *   pulled plug, because the grant and the transport are different things: revoking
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
            ref={editButtonRef}
            description={localize('com_ui_edit')}
            side="top"
            render={
              <Button
                type="button"
                variant="row-action"
                size="icon-xs"
                aria-label={localize('com_ui_edit')}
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
              aria-label={localize('com_nav_mcp_status_connecting', { 0: serverName })}
            />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={rowActionSlotClasses({ open: pinned })}>
      {/* Edit button - opens MCPServerDialog to edit server definition */}
      {canEdit && (
        <RowAction
          pinned={pinned}
          ref={editButtonRef}
          label={localize('com_ui_edit')}
          onClick={onEditClick}
        >
          <Pencil className="size-4" aria-hidden="true" />
        </RowAction>
      )}

      {/* Connect button - for disconnected or error states */}
      {(isDisconnected || isError) && !requestScoped && (
        <RowAction
          pinned={pinned}
          label={localize('com_nav_mcp_connect')}
          onClick={() => onInitialize()}
        >
          <PlugZap className="size-4" aria-hidden="true" />
        </RowAction>
      )}

      {/* On-demand servers stay idle between requests, so their user variables
          must remain configurable without a live transport connection. */}
      {(isConnected || requestScoped) && hasCustomUserVars && (
        <RowAction pinned={pinned} label={localize('com_ui_configure')} onClick={onConfigClick}>
          <KeyRound className="size-4" aria-hidden="true" />
        </RowAction>
      )}

      {/* Refresh button - for connected servers (allows reconnection) */}
      {isConnected && !requestScoped && (
        <RowAction
          pinned={pinned}
          label={localize('com_nav_mcp_reconnect')}
          onClick={() => onInitialize()}
        >
          <RefreshCw className="size-4" aria-hidden="true" />
        </RowAction>
      )}

      {/* Revoke button - for OAuth servers (available regardless of connection state) */}
      {serverStatus?.requiresOAuth && onRevoke && (
        <Revoke serverName={serverName} kind="oauth" onConfirm={onRevoke}>
          <RowAction pinned={pinned} label={localize('com_ui_revoke')}>
            <Unlink className="text-text-destructive size-4" aria-hidden="true" />
          </RowAction>
        </Revoke>
      )}
    </div>
  );
}

/** A revealed row action with its tooltip: the label is both the tooltip and the name. */
const RowAction = React.forwardRef<
  HTMLDivElement,
  {
    label: string;
    onClick?: (e: React.MouseEvent) => void;
    children: React.ReactNode;
    pinned?: boolean;
  }
>(function RowAction({ label, children, onClick, pinned = false, ...props }, ref) {
  return (
    <TooltipAnchor
      {...props}
      ref={ref}
      description={label}
      side="top"
      render={
        <Button
          type="button"
          variant={pinned ? 'ghost' : 'row-action-reveal'}
          size="icon-xs"
          aria-label={label}
          onClick={onClick}
        >
          {children}
        </Button>
      }
    />
  );
});
