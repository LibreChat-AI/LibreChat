import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogHeader,
  OGDialogTitle,
  Spinner,
} from '@librechat/client';
import type { FormEvent, ReactNode, RefObject } from 'react';
import { useLocalize } from '~/hooks';

/** A dialog that saves one secret. While it saves, it stays open. */
export default function Shell({
  title,
  detail,
  saving,
  canSave,
  firstRef,
  triggerRef,
  children,
  onClose,
  onSave,
}: {
  title: string;
  detail: string;
  saving: boolean;
  canSave: boolean;
  /** The field to start in; without one in the form, the dialog itself has the focus. */
  firstRef?: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  onClose: () => void;
  onSave: () => void;
}) {
  const localize = useLocalize();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (canSave && !saving) onSave();
  };
  return (
    <OGDialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <OGDialogContent
        className="w-11/12 max-w-xl gap-0"
        focusOutline="hidden"
        onOpenAutoFocus={(event) => {
          if (firstRef == null) return;
          event.preventDefault();
          const dialog = event.currentTarget;
          (firstRef.current ?? (dialog instanceof HTMLElement ? dialog : null))?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          triggerRef.current?.focus();
        }}
      >
        <OGDialogHeader className="space-y-0 pe-8 pb-4 text-start">
          <OGDialogTitle className="text-base font-semibold">{title}</OGDialogTitle>
          <OGDialogDescription className="m-0">{detail}</OGDialogDescription>
        </OGDialogHeader>
        <form onSubmit={submit} noValidate>
          {/* The padding keeps the focus rings of the fields inside the scrolling part. */}
          <div className="flex max-h-[68dvh] flex-col gap-4 overflow-y-auto p-0.5">{children}</div>
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              {localize('com_ui_cancel')}
            </Button>
            <Button type="submit" variant="submit" disabled={!canSave || saving} aria-busy={saving}>
              {saving && <Spinner className="size-4" aria-hidden="true" />}
              {localize('com_ui_save')}
            </Button>
          </div>
        </form>
      </OGDialogContent>
    </OGDialog>
  );
}
