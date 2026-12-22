import { useEffect, useRef } from 'react';
import {
  cn,
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { TChatProjectFile } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { restoreDialogFocus } from './focus';
import { useLocalize } from '~/hooks';

type Props = {
  onClose: () => void;
  file: TChatProjectFile;
  onRemove: (fileId: string) => Promise<boolean>;
  isRemoving: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  fallbackTriggerRef: RefObject<HTMLElement | null>;
};

export default function ProjectFileDialog({
  onClose,
  file,
  onRemove,
  isRemoving,
  triggerRef,
  fallbackTriggerRef,
}: Props) {
  const localize = useLocalize();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const removedRef = useRef(false);
  const displayName = file.filename || localize('com_files_unnamed');
  const removeLabel = localize('com_ui_remove');

  useEffect(() => {
    if (!isRemoving && !removedRef.current && document.activeElement === document.body) {
      confirmRef.current?.focus();
    }
  }, [isRemoving]);

  const handleConfirmRemove = async () => {
    if (isRemoving) return;
    if (await onRemove(file.file_id)) {
      removedRef.current = true;
      onClose();
    }
  };

  return (
    <OGDialog
      open
      onOpenChange={(open) => {
        if (!open && !isRemoving) onClose();
      }}
      triggerRef={triggerRef}
    >
      <OGDialogContent
        role="alertdialog"
        showCloseButton={false}
        className="w-11/12 max-w-md"
        onEscapeKeyDown={(event) => {
          if (isRemoving) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isRemoving) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) =>
          restoreDialogFocus(event, {
            deleted: removedRef.current,
            triggerRef,
            fallbackTriggerRef,
            deletedFallbackRef: fallbackTriggerRef,
          })
        }
        onClick={(event) => event.stopPropagation()}
      >
        <OGDialogHeader>
          <OGDialogTitle className="wrap-anywhere">
            {localize('com_ui_project_file_remove_title', { name: displayName })}
          </OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_project_file_remove_body')}</OGDialogDescription>
        </OGDialogHeader>
        <OGDialogFooter>
          <OGDialogClose asChild>
            <Button
              type="button"
              variant="outline"
              aria-label={localize('com_ui_cancel')}
              disabled={isRemoving}
            >
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            ref={confirmRef}
            type="button"
            variant="destructive"
            disabled={isRemoving}
            aria-busy={isRemoving || undefined}
            aria-label={removeLabel}
            onClick={() => void handleConfirmRemove()}
          >
            <span className="inline-grid place-items-center">
              <span
                aria-hidden={isRemoving || undefined}
                className={cn('col-start-1 row-start-1', isRemoving && 'opacity-0')}
              >
                {removeLabel}
              </span>
              {isRemoving && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
            </span>
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
