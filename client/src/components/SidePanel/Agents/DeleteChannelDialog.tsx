import {
  Alert,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Spinner,
} from '@librechat/client';
import type { ComponentProps, RefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

interface DeleteChannelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  loading: boolean;
  disabled?: boolean;
  /** Already-localized text for a failed attempt, shown inside the dialog. */
  error?: string;
  triggerRef?: RefObject<HTMLElement | null>;
  /** Defaults to the delete wording; the disable confirmation passes its own. */
  title?: TranslationKeys;
  description?: TranslationKeys;
  confirmLabel?: TranslationKeys;
  /** Where focus lands on close, for callers whose trigger can disappear with the action. */
  onCloseAutoFocus?: ComponentProps<typeof AlertDialogContent>['onCloseAutoFocus'];
}

/** Confirms a destructive connection action with a solid destructive CTA inside an AlertDialog. */
export default function DeleteChannelDialog({
  open,
  onOpenChange,
  onConfirm,
  loading,
  disabled = false,
  error,
  triggerRef,
  title = 'com_ui_channels_delete_title',
  description = 'com_ui_channels_delete_confirm',
  confirmLabel = 'com_ui_delete',
  onCloseAutoFocus,
}: DeleteChannelDialogProps) {
  const localize = useLocalize();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && loading) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent
        className="w-11/12 max-w-md"
        onCloseAutoFocus={
          onCloseAutoFocus ??
          ((event) => {
            if (triggerRef?.current?.isConnected) {
              event.preventDefault();
              triggerRef.current.focus();
            }
          })
        }
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{localize(title)}</AlertDialogTitle>
          <AlertDialogDescription>{localize(description)}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <Alert variant="error">{error}</Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel asChild className="mt-0">
            <Button type="button" variant="outline" disabled={loading}>
              {localize('com_ui_cancel')}
            </Button>
          </AlertDialogCancel>
          <Button
            type="button"
            variant="destructive"
            disabled={disabled || loading}
            aria-busy={loading}
            onClick={onConfirm}
          >
            {loading && <Spinner className="size-4" aria-hidden="true" />}
            {localize(confirmLabel)}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
