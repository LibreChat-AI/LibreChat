import { useRef, useState } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import { ResourceType } from 'librechat-data-provider';
import { Button, OGDialog, OGDialogTemplate, Spinner, TooltipAnchor } from '@librechat/client';
import type { MenuItemProps } from '~/common/menus';
import type { MCPServerDefinition } from '~/hooks';
import { usePublishEntry } from '~/components/Marketplace/Publish';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { Actions } from '~/components/Workspace/Page/More';
import { useLocalize } from '~/hooks';

/** What can be done to a stored server besides editing it. Delete and Share sit in the bar as
 *  their own buttons; only "Discard changes" stays behind "...", shown while there are edits. */
export default function Menu({
  server,
  canShare,
  dirty,
  deleting,
  onDiscard,
  onDelete,
}: {
  server: MCPServerDefinition;
  canShare: boolean;
  /** Whether the form holds edits the stored server does not have. */
  dirty: boolean;
  deleting: boolean;
  onDiscard: () => void;
  onDelete: () => void;
}) {
  const localize = useLocalize();
  const [confirming, setConfirming] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const name = server.config?.title || server.serverName;
  const publish = usePublishEntry({
    kind: 'mcpServer',
    sourceId: server.dbId,
    name,
    summary: server.config?.description,
  });

  const items: MenuItemProps[] = [
    ...(publish.item ? [publish.item] : []),
    {
      label: localize('com_agents_editor_leave_discard'),
      icon: <RotateCcw className="text-text-secondary size-4" aria-hidden="true" />,
      show: dirty,
      onClick: onDiscard,
    },
  ];

  return (
    <>
      <Actions items={items} />
      {publish.dialog}
      <TooltipAnchor
        description={localize('com_ui_delete')}
        render={
          <Button
            ref={deleteRef}
            type="button"
            variant="ghost"
            size="icon-button-sm"
            aria-label={localize('com_ui_delete_mcp_server_name', { 0: name })}
            disabled={deleting}
            onClick={() => setConfirming(true)}
          >
            <Trash2 className="text-text-destructive size-4" aria-hidden="true" />
          </Button>
        }
      />
      <OGDialog open={confirming} onOpenChange={setConfirming} triggerRef={deleteRef}>
        <OGDialogTemplate
          title={localize('com_ui_delete_mcp_server')}
          className="w-11/12 max-w-md"
          description={localize('com_ui_mcp_server_delete_confirm', { 0: server.serverName })}
          selection={
            <Button
              onClick={onDelete}
              variant="destructive"
              aria-live="polite"
              aria-label={deleting ? localize('com_ui_deleting') : localize('com_ui_delete')}
            >
              {deleting ? (
                <Spinner aria-label={localize('com_ui_deleting')} />
              ) : (
                localize('com_ui_delete')
              )}
            </Button>
          }
        />
      </OGDialog>
      {canShare && (
        <GenericGrantAccessDialog
          compact
          resourceDbId={server.dbId}
          resourceName={server.config.title || ''}
          resourceType={ResourceType.MCPSERVER}
        />
      )}
    </>
  );
}
