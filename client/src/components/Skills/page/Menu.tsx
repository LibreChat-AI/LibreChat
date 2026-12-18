import { useRef, useState } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import { ResourceType } from 'librechat-data-provider';
import { Button, TooltipAnchor } from '@librechat/client';
import type { TSkill } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import { usePublishEntry } from '~/components/Marketplace/Publish';
import DeleteSkill from '~/components/Skills/dialogs/DeleteSkill';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { Actions } from '~/components/Workspace/Page/More';
import Learned from '~/components/Skills/page/Learned';
import { useLocalize } from '~/hooks';

/** What can be done to a skill besides editing it. Delete and Share sit in the bar as
 *  their own buttons; only "Discard changes" stays behind "...", shown while there are edits. */
export default function Menu({
  skill,
  canShare,
  canDelete,
  dirty,
  onDiscard,
  onDeleted,
}: {
  skill: TSkill;
  canShare: boolean;
  canDelete: boolean;
  /** Whether the form holds edits the stored skill does not have. */
  dirty: boolean;
  onDiscard: () => void;
  onDeleted: () => void;
}) {
  const localize = useLocalize();
  const [deleting, setDeleting] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const publish = usePublishEntry({
    kind: 'skill',
    sourceId: skill._id,
    name: skill.name,
    summary: skill.description,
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
      {canDelete && (
        <>
          <TooltipAnchor
            description={localize('com_ui_delete')}
            render={
              <Button
                ref={deleteRef}
                type="button"
                variant="ghost"
                size="icon-button-sm"
                aria-label={localize('com_ui_delete')}
                onClick={() => setDeleting(true)}
              >
                <Trash2 className="text-text-destructive size-4" aria-hidden="true" />
              </Button>
            }
          />
          <DeleteSkill
            open={deleting}
            onOpenChange={setDeleting}
            triggerRef={deleteRef}
            skillId={skill._id}
            skillName={skill.name}
            onDelete={onDeleted}
          />
        </>
      )}
      {canShare && (
        <GenericGrantAccessDialog
          compact
          resourceDbId={skill._id}
          resourceName={skill.name}
          resourceType={ResourceType.SKILL}
          notice={<Learned skill={skill} />}
        />
      )}
    </>
  );
}
