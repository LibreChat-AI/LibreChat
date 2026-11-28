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
  onClose,
  onConfirm,
}: {
  files: TFile[];
  triggerRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const localize = useLocalize();
  const submitted = useRef(false);
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) => {
          const target = submitted.current
            ? document.getElementById('my-files-list')
            : triggerRef.current;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{localize('com_ui_delete')}</AlertDialogTitle>
          <AlertDialogDescription>
            {files.length === 1
              ? localize('com_files_confirm_delete_named', { 0: files[0].filename })
              : localize('com_files_confirm_delete_selection', { 0: String(files.length) })}
          </AlertDialogDescription>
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
            {localize('com_ui_delete')}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
