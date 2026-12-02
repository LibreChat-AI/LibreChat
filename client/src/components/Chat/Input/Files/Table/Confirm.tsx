import { useRef } from 'react';
import {
  Button,
  OGDialog,
  OGDialogTemplate,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@librechat/client';
import type { TFile } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

export default function Confirm({
  files,
  triggerRef,
  permanent = false,
  onClose,
  onConfirm,
}: {
  files: Pick<TFile, 'filename'>[];
  permanent?: boolean;
  triggerRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const localize = useLocalize();
  const submitted = useRef(false);
  const close = (open: boolean) => {
    if (!open) onClose();
  };
  const restoreFocus = (event: Event) => {
    const target =
      submitted.current || !triggerRef.current?.isConnected
        ? document.getElementById(permanent ? 'my-files-trash-list' : 'my-files-list')
        : triggerRef.current;
    if (target?.isConnected) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  };
  const confirm = () => {
    submitted.current = true;
    onConfirm();
    onClose();
  };
  if (permanent) {
    const title = localize('com_files_purge');
    return (
      <OGDialog open onOpenChange={close}>
        <OGDialogTemplate
          className="max-w-md"
          title={title}
          description={localize('com_files_purge_confirm', { 0: files[0].filename })}
          onCloseAutoFocus={restoreFocus}
          selection={
            <Button variant="destructive" onClick={confirm}>
              {title}
            </Button>
          }
        />
      </OGDialog>
    );
  }
  const description =
    files.length === 1
      ? localize('com_files_confirm_delete_named', { 0: files[0].filename })
      : localize('com_files_confirm_delete_selection', { 0: String(files.length) });
  return (
    <AlertDialog open onOpenChange={close}>
      <AlertDialogContent className="w-11/12 max-w-md" onCloseAutoFocus={restoreFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{localize('com_files_move_to_trash')}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button variant="outline">{localize('com_ui_cancel')}</Button>
          </AlertDialogCancel>
          <Button variant="destructive" onClick={confirm}>
            {localize('com_files_move_to_trash')}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
