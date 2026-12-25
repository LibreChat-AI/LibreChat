import {
  Button,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { RefObject } from 'react';
import { useLocalize } from '~/hooks';

/** Asked before unsaved edits would be dropped by going back to the list. */
export default function Leave({
  open,
  onOpenChange,
  onDiscard,
  onSave,
  canSave = true,
  triggerRef,
  description,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDiscard: () => void;
  onSave: () => void;
  canSave?: boolean;
  triggerRef?: RefObject<HTMLElement | null>;
  /** What is lost by leaving, when it is not an agent's edits. */
  description?: string;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent className="w-11/12 max-w-md" showCloseButton={false}>
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_agents_editor_leave_title')}</OGDialogTitle>
          <OGDialogDescription>
            {description ?? localize('com_agents_editor_leave_desc')}
          </OGDialogDescription>
        </OGDialogHeader>
        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center">
          <Button type="button" variant="destructive-soft" onClick={onDiscard}>
            {localize('com_agents_editor_leave_discard')}
          </Button>
          <OGDialogClose asChild>
            <Button type="button" variant="outline" className="sm:ms-auto">
              {/* With nothing left to save there is nothing left to edit either. */}
              {localize(canSave ? 'com_agents_editor_leave_keep' : 'com_ui_cancel')}
            </Button>
          </OGDialogClose>
          {canSave && (
            <Button type="button" variant="submit" onClick={onSave}>
              {localize('com_agents_editor_leave_save')}
            </Button>
          )}
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
