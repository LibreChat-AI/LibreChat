import {
  Button,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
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
  isSaving = false,
  triggerRef,
  description,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDiscard: () => void;
  onSave: () => void;
  canSave?: boolean;
  /** A save is under way: another one waits, and what it sends cannot be discarded. */
  isSaving?: boolean;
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
        {canSave ? (
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center">
            <Button
              type="button"
              variant="destructive-soft"
              onClick={onDiscard}
              disabled={isSaving}
            >
              {localize('com_agents_editor_leave_discard')}
            </Button>
            <OGDialogClose asChild>
              <Button type="button" variant="outline" className="sm:ms-auto">
                {localize('com_agents_editor_leave_keep')}
              </Button>
            </OGDialogClose>
            <Button type="button" variant="submit" onClick={onSave} disabled={isSaving}>
              {localize('com_agents_editor_leave_save')}
            </Button>
          </div>
        ) : (
          /* With nothing left to save there is nothing left to edit either: a plain confirmation. */
          <OGDialogFooter>
            <OGDialogClose asChild>
              <Button type="button" variant="outline">
                {localize('com_ui_cancel')}
              </Button>
            </OGDialogClose>
            <Button type="button" variant="destructive" onClick={onDiscard} disabled={isSaving}>
              {localize('com_agents_editor_leave_discard')}
            </Button>
          </OGDialogFooter>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}
