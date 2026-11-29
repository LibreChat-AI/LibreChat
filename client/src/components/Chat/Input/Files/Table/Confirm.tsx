import { useRef } from 'react';
import {
  Button,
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
  let description = localize('com_files_confirm_delete_selection', { 0: String(files.length) });
  if (permanent) description = localize('com_files_purge_confirm', { 0: files[0].filename });
  else if (files.length === 1)
    description = localize('com_files_confirm_delete_named', { 0: files[0].filename });
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) => {
          const target =
            submitted.current || !triggerRef.current?.isConnected
              ? document.getElementById(permanent ? 'my-files-trash-list' : 'my-files-list')
              : triggerRef.current;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {localize(permanent ? 'com_files_purge' : 'com_files_move_to_trash')}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button variant="outline">{localize('com_ui_cancel')}</Button>
          </AlertDialogCancel>
          <Button
            variant="destructive"
            onClick={() => {
              submitted.current = true;
              onConfirm();
              onClose();
            }}
          >
            {localize(permanent ? 'com_files_purge' : 'com_files_move_to_trash')}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
