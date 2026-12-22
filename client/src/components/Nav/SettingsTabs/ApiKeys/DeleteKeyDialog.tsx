import { useDeleteAgentApiKeyMutation } from 'librechat-data-provider/react-query';
import {
  cn,
  Button,
  Spinner,
  OGDialog,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import type { RefObject } from 'react';
import { useLocalize } from '~/hooks';

type DeleteKeyDialogProps = {
  id: string;
  name: string;
  keyPrefix: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
};

export default function DeleteKeyDialog({
  id,
  name,
  keyPrefix,
  open,
  onOpenChange,
  triggerRef,
}: DeleteKeyDialogProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const deleteMutation = useDeleteAgentApiKeyMutation();

  const handleDelete = () => {
    if (deleteMutation.isLoading) {
      return;
    }
    deleteMutation.mutate(id, {
      onSuccess: () => {
        showToast({ message: localize('com_ui_api_key_deleted'), status: 'success' });
        onOpenChange(false);
      },
      onError: () => {
        showToast({ message: localize('com_ui_api_key_delete_error'), status: 'error' });
      },
    });
  };

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_delete_api_key')}
        className="max-w-[28.125rem] grid-cols-1"
        footerClassName="sm:flex-wrap"
        cancelDisabled={deleteMutation.isLoading}
        onEscapeKeyDown={(event) => {
          if (deleteMutation.isLoading) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (deleteMutation.isLoading) {
            event.preventDefault();
          }
        }}
        main={
          <div className="min-w-0 space-y-3 text-start">
            <p className="text-text-primary text-sm wrap-anywhere">
              {localize('com_ui_api_key_delete_confirm', { 0: name })}
            </p>
            <div className="border-border-light bg-surface-secondary flex min-w-0 items-center rounded-lg border px-3 py-2">
              <code dir="ltr" className="text-text-secondary font-mono text-xs wrap-anywhere">
                {keyPrefix}…
              </code>
            </div>
            <p className="text-text-secondary text-sm wrap-anywhere">
              {localize('com_ui_api_key_delete_warning')}
            </p>
          </div>
        }
        selection={
          <Button
            type="button"
            variant="destructive"
            onClick={handleDelete}
            disabled={deleteMutation.isLoading}
            aria-busy={deleteMutation.isLoading}
            aria-label={localize('com_ui_delete')}
          >
            <span className="inline-grid place-items-center">
              <span
                aria-hidden={deleteMutation.isLoading || undefined}
                className={cn('col-start-1 row-start-1', deleteMutation.isLoading && 'opacity-0')}
              >
                {localize('com_ui_delete')}
              </span>
              {deleteMutation.isLoading && (
                <Spinner size={16} className="col-start-1 row-start-1 size-4" />
              )}
            </span>
          </Button>
        }
      />
    </OGDialog>
  );
}
