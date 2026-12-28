import { useRef, useState } from 'react';
import { RotateCcw, Trash2, History } from 'lucide-react';
import type { TPromptGroup } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import DeletePrompt from '~/components/Prompts/dialogs/DeletePrompt';
import DeleteGroup from '~/components/Prompts/dialogs/DeleteGroup';
import SharePrompt from '~/components/Prompts/dialogs/SharePrompt';
import { usePublishEntry } from '~/components/Marketplace/Publish';
import { Actions } from '~/components/Workspace/Page/More';
import { useLocalize } from '~/hooks';

/** What can be done to a prompt besides editing it. Share sits in the bar as its own
 *  button; the menu holds the rest: deleting one version, discarding edits, deleting it. */
export default function Menu({
  group,
  version,
  canDelete,
  dirty,
  onDiscard,
  onDeleted,
  onVersionDeleted,
}: {
  group: TPromptGroup;
  /** The version picked in the history, when it can be deleted on its own. */
  version?: { id: string; number: number; live: boolean };
  canDelete: boolean;
  /** Whether the form holds edits the stored prompt does not have. */
  dirty: boolean;
  onDiscard: () => void;
  onDeleted: () => void;
  onVersionDeleted: () => void;
}) {
  const localize = useLocalize();
  const [deleting, setDeleting] = useState(false);
  const [deletingVersion, setDeletingVersion] = useState(false);
  /* The version the confirmation was opened for: deleting it moves the selection on while
     the dialog is still closing. */
  const [target, setTarget] = useState(version);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const versionRef = useRef<HTMLButtonElement>(null);
  const publish = usePublishEntry({
    kind: 'prompt',
    sourceId: group._id,
    name: group.name,
    summary: group.oneliner,
  });

  const items: MenuItemProps[] = [
    ...(publish.item ? [publish.item] : []),
    {
      label: localize('com_ui_prompt_delete_version'),
      icon: <History className="text-text-secondary size-4" aria-hidden="true" />,
      show: canDelete && version != null,
      hideOnClick: false,
      ref: versionRef,
      onClick: () => {
        setTarget(version);
        setDeletingVersion(true);
      },
    },
    {
      label: localize('com_agents_editor_leave_discard'),
      icon: <RotateCcw className="text-text-secondary size-4" aria-hidden="true" />,
      show: dirty,
      onClick: onDiscard,
    },
    {
      separate: true,
      show: canDelete && (publish.item != null || version != null || dirty),
    },
    {
      label: localize('com_ui_prompt_delete'),
      icon: <Trash2 className="text-text-destructive size-4" aria-hidden="true" />,
      show: canDelete,
      /** Opens a dialog, so the menu stays mounted and hands it this item to return focus to. */
      hideOnClick: false,
      ref: deleteRef,
      onClick: () => setDeleting(true),
    },
  ];

  return (
    <>
      <Actions items={items} />
      {publish.dialog}
      {canDelete && (
        <>
          <DeleteGroup
            open={deleting}
            onOpenChange={setDeleting}
            triggerRef={deleteRef}
            groupId={group._id ?? ''}
            groupName={group.name}
            onDelete={onDeleted}
          />
          <DeletePrompt
            open={deletingVersion}
            onOpenChange={setDeletingVersion}
            triggerRef={versionRef}
            promptId={target?.id}
            groupId={group._id ?? ''}
            promptName={group.name}
            versionNumber={target?.number}
            isLive={target?.live}
            onDelete={onVersionDeleted}
          />
        </>
      )}
      <SharePrompt group={group} disabled={false} compact={true} />
    </>
  );
}
