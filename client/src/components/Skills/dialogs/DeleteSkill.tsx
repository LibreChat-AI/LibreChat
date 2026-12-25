import { OGDialog, OGDialogTemplate, useToastContext } from '@librechat/client';
import type { RefObject } from 'react';
import { useDeleteSkillMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

interface DeleteSkillProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The menu item that opened the dialog, so focus has somewhere to return to. */
  triggerRef?: RefObject<HTMLElement | null>;
  skillId: string;
  skillName: string;
  onDelete?: () => void;
}

/** Asks before a skill is deleted for good. Opened from the page's menu, which owns the
 *  trigger, so this renders the dialog alone. */
export default function DeleteSkill({
  open,
  onOpenChange,
  triggerRef,
  skillId,
  skillName,
  onDelete,
}: DeleteSkillProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const deleteSkill = useDeleteSkillMutation({
    onSuccess: (response) => {
      const unfinished = response.cleanupComplete === false && !response.cleanupDeferred;
      showToast({
        status: unfinished ? 'error' : 'success',
        message: localize(unfinished ? 'com_ui_skill_delete_partial' : 'com_ui_skill_deleted'),
      });
      onDelete?.();
    },
    onError: () => {
      showToast({ status: 'error', message: localize('com_ui_skill_delete_error') });
    },
  });

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_delete')}
        className="max-w-[28.125rem]"
        main={
          <p className="text-text-primary text-start text-sm">
            {localize('com_ui_skill_delete_confirm', { 0: skillName })}
          </p>
        }
        selection={{
          selectHandler: () => {
            if (!deleteSkill.isLoading) {
              deleteSkill.mutate({ id: skillId });
            }
          },
          selectClasses:
            'bg-surface-destructive hover:bg-surface-destructive-hover transition-colors duration-200 text-text-on-status',
          selectText: localize('com_ui_delete'),
        }}
      />
    </OGDialog>
  );
}
