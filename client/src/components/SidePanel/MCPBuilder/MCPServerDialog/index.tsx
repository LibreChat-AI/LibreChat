import React, { useRef, useState, useEffect } from 'react';
import { ResourceType, hasPermissions, PermissionBits } from 'librechat-data-provider';
import {
  Button,
  Spinner,
  TrashIcon,
  TooltipAnchor,
  OGDialog,
  OGDialogTemplate,
  useMediaQuery,
} from '@librechat/client';
import type { MCPServerDefinition } from '~/hooks';
import { CardContext } from '~/components/Workspace/Page/Section';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { useMCPServerForm } from './hooks/useMCPServerForm';
import { useMCPShare } from './hooks/useMCPShare';
import RedirectDialog from './RedirectDialog';
import MCPServerForm from './MCPServerForm';
import { useLocalize } from '~/hooks';

interface MCPServerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children?: React.ReactNode;
  triggerRef?: React.MutableRefObject<HTMLDivElement | HTMLButtonElement | null>;
  onDelete?: () => void;
  server?: MCPServerDefinition | null;
}

export default function MCPServerDialog({
  open,
  onOpenChange,
  children,
  onDelete,
  triggerRef,
  server,
}: MCPServerDialogProps) {
  const localize = useLocalize();

  const deleteRef = useRef<HTMLButtonElement>(null);
  // State for dialogs
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [createdServerId, setCreatedServerId] = useState<string | null>(null);

  // Form hook
  const formHook = useMCPServerForm({
    server,
    onSuccess: (serverName, isOAuth) => {
      if (isOAuth) {
        setCreatedServerId(serverName);
      } else {
        onOpenChange(false);
        setTimeout(() => {
          triggerRef?.current?.focus();
        }, 0);
      }
    },
    onClose: () => {
      setShowDeleteConfirm(false);
      onDelete?.();
      onOpenChange(false);
      setTimeout(() => {
        triggerRef?.current?.focus();
      }, 0);
    },
  });

  const { isEditMode, isSubmitting, isDeleting, onSubmit, handleDelete, resetForm } = formHook;

  const canDelete =
    server != null && hasPermissions(server.effectivePermissions, PermissionBits.DELETE);
  const shown = useRef<string | null>(null);
  const serverName = server?.serverName ?? '';

  /* `server` is rebuilt when the server list reloads under an open dialog, which is no reason
   * to drop what was edited here: only opening the dialog, or showing another server, is. */
  useEffect(() => {
    if (open) {
      resetForm(shown.current === serverName);
    }
    shown.current = open ? serverName : null;
  }, [open, serverName, resetForm]);

  const shouldShowShareButton = useMCPShare(server);
  const narrow = useMediaQuery('(max-width: 40rem)');
  const share =
    isEditMode && shouldShowShareButton && server ? (
      <GenericGrantAccessDialog
        resourceDbId={server.dbId}
        resourceName={server.config.title || ''}
        resourceType={ResourceType.MCPSERVER}
      />
    ) : null;

  return (
    <>
      {/* Delete confirmation dialog */}
      <OGDialog
        open={canDelete && showDeleteConfirm}
        triggerRef={deleteRef}
        onOpenChange={(isOpen) => setShowDeleteConfirm(isOpen)}
      >
        <OGDialogTemplate
          onCloseAutoFocus={(event) => {
            if (deleteRef.current) {
              event.preventDefault();
              deleteRef.current.focus();
            }
          }}
          title={localize('com_ui_delete_mcp_server')}
          className="w-11/12 max-w-md"
          description={localize('com_ui_mcp_server_delete_confirm', { 0: server?.serverName })}
          selection={
            <Button
              onClick={handleDelete}
              disabled={isDeleting}
              variant="destructive"
              aria-live="polite"
              aria-label={isDeleting ? localize('com_ui_deleting') : localize('com_ui_delete')}
            >
              {isDeleting ? (
                <Spinner aria-label={localize('com_ui_deleting')} />
              ) : (
                localize('com_ui_delete')
              )}
            </Button>
          }
        />
      </OGDialog>

      <RedirectDialog
        serverName={createdServerId}
        onClose={() => {
          onOpenChange(false);
          setCreatedServerId(null);
        }}
      />

      {/* Main Dialog */}
      <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
        {children}
        <OGDialogTemplate
          title={
            isEditMode ? localize('com_ui_edit_mcp_server') : localize('com_ui_add_mcp_server')
          }
          description={
            isEditMode
              ? localize('com_ui_edit_mcp_server_dialog_description', {
                  serverName: server?.serverName || '',
                })
              : undefined
          }
          onCloseAutoFocus={(event) => {
            if (triggerRef?.current?.isConnected) {
              event.preventDefault();
              triggerRef.current.focus();
            }
          }}
          showCloseButton={false}
          className="w-11/12 grid-cols-1 md:max-w-3xl"
          headerClassName="wrap-anywhere"
          /* Left to itself the dialog would start on the share button, not in the form. */
          onOpenAutoFocus={(event) => {
            const field = document.getElementById('mcp-title');
            if (isEditMode && field != null) {
              event.preventDefault();
              field.focus();
            }
          }}
          /* Opened from a card of a page, its groups are the dialog's own and no part of that card. */
          main={
            <CardContext.Provider value={false}>
              {narrow && share && <div className="mb-4">{share}</div>}
              <MCPServerForm formHook={formHook} />
            </CardContext.Provider>
          }
          headerAction={narrow ? null : share}
          leftButtons={
            canDelete ? (
              <TooltipAnchor
                description={localize('com_ui_delete_mcp_server')}
                render={
                  <Button
                    ref={deleteRef}
                    variant="ghost"
                    size="icon"
                    aria-label={localize('com_ui_delete_mcp_server_name', {
                      0: server?.config?.title || server?.serverName || '',
                    })}
                    onClick={() => setShowDeleteConfirm(true)}
                    disabled={isSubmitting || isDeleting}
                  >
                    <TrashIcon aria-hidden="true" />
                  </Button>
                }
              />
            ) : null
          }
          buttons={
            <Button
              type="button"
              variant={isEditMode ? 'default' : 'submit'}
              onClick={onSubmit}
              disabled={isSubmitting || isDeleting || !formHook.filled}
              aria-live="polite"
              aria-label={
                isSubmitting
                  ? localize(isEditMode ? 'com_ui_updating' : 'com_ui_creating')
                  : localize(isEditMode ? 'com_ui_update_mcp_server' : 'com_ui_create_mcp_server')
              }
            >
              {isSubmitting ? (
                <Spinner className="size-4" aria-label={localize('com_ui_saving')} />
              ) : (
                localize(isEditMode ? 'com_ui_update' : 'com_ui_create')
              )}
            </Button>
          }
        />
      </OGDialog>
    </>
  );
}
