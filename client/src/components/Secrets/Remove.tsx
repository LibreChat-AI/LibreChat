import { OGDialog, OGDialogTemplate } from '@librechat/client';
import type { RefObject } from 'react';
import { useLocalize } from '~/hooks';

/** Asks before a value is deleted, which nothing can bring back. */
export default function Remove({
  title,
  text,
  loading,
  triggerRef,
  onClose,
  onRemove,
}: {
  title: string;
  text: string;
  loading: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRemove: () => void;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open onOpenChange={(open) => !open && !loading && onClose()}>
      <OGDialogTemplate
        showCloseButton={false}
        title={title}
        className="max-w-[28.125rem]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          triggerRef.current?.focus();
        }}
        main={<p className="text-text-primary text-start text-sm wrap-anywhere">{text}</p>}
        selection={{
          isLoading: loading,
          selectHandler: onRemove,
          selectClasses:
            'bg-surface-destructive hover:bg-surface-destructive-hover transition-colors duration-200 text-text-on-status',
          selectText: localize('com_ui_remove'),
        }}
      />
    </OGDialog>
  );
}
