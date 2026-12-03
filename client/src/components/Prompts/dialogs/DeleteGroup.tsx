import { OGDialog, OGDialogTemplate, useToastContext } from '@librechat/client';
import type { RefObject } from 'react';
import { useDeletePromptGroup } from '~/data-provider';
import { getPromptMutationErrorKey } from '~/utils';
import { useLocalize } from '~/hooks';

interface DeleteGroupProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The button that opened the dialog, so focus has somewhere to return to. */
  triggerRef?: RefObject<HTMLElement | null>;
  groupId: string;
  groupName: string;
  onDelete?: () => void;
}

/** Asks before a prompt is deleted for good, with every version it has. */
export default function DeleteGroup({
  open,
  onOpenChange,
  triggerRef,
  groupId,
  groupName,
  onDelete,
}: DeleteGroupProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const deleteGroup = useDeletePromptGroup({
    onSuccess: () => {
      onOpenChange(false);
      showToast({
        status: 'success',
        message: localize('com_ui_prompt_deleted_group', { 0: groupName }),
      });
      onDelete?.();
    },
    onError: (error) => {
      showToast({
        status: 'error',
        message: localize(getPromptMutationErrorKey(error, 'com_ui_prompt_delete_error')),
      });
    },
  });

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_delete_prompt')}
        className="max-w-[28.125rem]"
        main={
          <p className="text-text-primary text-start text-sm">
            {localize('com_ui_prompt_delete_confirm', { 0: groupName })}
          </p>
        }
        selection={{
          selectHandler: () => {
            if (!deleteGroup.isLoading) {
              deleteGroup.mutate({ id: groupId });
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
