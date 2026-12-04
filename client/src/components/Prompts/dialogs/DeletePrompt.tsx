import { OGDialog, OGDialogTemplate, useToastContext } from '@librechat/client';
import type { RefObject } from 'react';
import { getPromptMutationErrorKey } from '~/utils';
import { useDeletePrompt } from '~/data-provider';
import { useLocalize } from '~/hooks';

interface DeletePromptProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The menu item that opened the dialog, so focus has somewhere to return to. */
  triggerRef?: RefObject<HTMLElement | null>;
  /** The version to delete. */
  promptId?: string;
  groupId: string;
  promptName: string;
  /** The number the version is listed under, as the history shows it. */
  versionNumber?: number;
  /** Whether the version is the one the prompt is used with. */
  isLive?: boolean;
  /** Called once the version is gone, whether or not the prompt went with it. */
  onDelete?: () => void;
}

/** Asks before one version of a prompt is deleted. The caller owns the trigger, so this
 *  renders the dialog alone. */
export default function DeletePrompt({
  open,
  onOpenChange,
  triggerRef,
  promptId,
  groupId,
  promptName,
  versionNumber,
  isLive = false,
  onDelete,
}: DeletePromptProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const deletePromptMutation = useDeletePrompt({
    onSuccess: () => {
      onOpenChange(false);
      onDelete?.();
    },
    onError: (error) => {
      showToast({
        status: 'error',
        message: localize(getPromptMutationErrorKey(error, 'com_ui_prompt_delete_error')),
      });
    },
  });

  if (!promptId) {
    return null;
  }

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_prompt_delete_version_title')}
        className="max-w-[28.125rem]"
        main={
          <div className="text-text-primary flex flex-col gap-2 text-start text-sm">
            <p>
              {localize('com_ui_delete_confirm_prompt_version_var', {
                0: versionNumber ?? '',
                1: promptName,
              })}
            </p>
            {isLive && <p>{localize('com_ui_delete_prompt_version_live')}</p>}
          </div>
        }
        selection={{
          selectHandler: () => {
            if (!deletePromptMutation.isLoading) {
              deletePromptMutation.mutate({ _id: promptId, groupId });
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
