import {
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
  useToastContext,
} from '@librechat/client';
import type { TArtifact } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { useDeleteArtifactMutation } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';

/** Asks before an artifact is deleted for everyone. Stays open until the server has answered. */
export default function Remove({
  artifact,
  onClose,
  triggerRef,
}: {
  artifact: TArtifact;
  onClose: () => void;
  triggerRef?: RefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { title, artifactId } = artifact;
  const { mutateAsync, isLoading } = useDeleteArtifactMutation(artifactId);

  /** Awaited, as the row with this dialog can be gone before its callbacks would run. */
  const remove = async () => {
    try {
      await mutateAsync();
      showToast({ status: 'success', message: localize('com_ui_exhibit_deleted', { 0: title }) });
      onClose();
    } catch {
      showToast({ status: 'error', message: localize('com_ui_exhibit_delete_error') });
    }
  };

  return (
    <OGDialog
      open
      triggerRef={triggerRef}
      onOpenChange={(open) => {
        if (!open && !isLoading) {
          onClose();
        }
      }}
    >
      <OGDialogContent role="alertdialog" showCloseButton={false} className="w-11/12 max-w-md">
        <OGDialogHeader>
          <OGDialogTitle className="wrap-anywhere">
            {localize('com_ui_exhibit_delete_title', { 0: title })}
          </OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_exhibit_delete_info')}</OGDialogDescription>
        </OGDialogHeader>
        <OGDialogFooter>
          <OGDialogClose asChild>
            <Button type="button" variant="outline" disabled={isLoading}>
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={isLoading}
            aria-busy={isLoading}
            onClick={() => void remove()}
          >
            {isLoading && <Spinner className="size-4" aria-hidden="true" />}
            {localize('com_ui_delete')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
