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
import { useWithdrawArtifactLinkMutation } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';

/**
 * Asks before the public link of an artifact is withdrawn, for someone who manages artifacts and
 * was not given this one: they may end the link but not see its address.
 */
export default function Unlink({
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
  const { mutateAsync, isLoading } = useWithdrawArtifactLinkMutation(artifactId);

  /** Awaited, as the row with this dialog can be gone before its callbacks would run. */
  const withdraw = async () => {
    try {
      const { withdrawn } = await mutateAsync();
      showToast({
        status: withdrawn ? 'success' : 'info',
        message: localize(withdrawn ? 'com_ui_exhibit_unlinked' : 'com_ui_exhibit_unlink_none', {
          0: title,
        }),
      });
      onClose();
    } catch {
      showToast({ status: 'error', message: localize('com_ui_exhibit_public_failed_save') });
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
            {localize('com_ui_exhibit_unlink_title', { 0: title })}
          </OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_exhibit_unlink_info')}</OGDialogDescription>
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
            onClick={() => void withdraw()}
          >
            {isLoading && <Spinner className="size-4" aria-hidden="true" />}
            {localize('com_ui_exhibit_public_withdraw_confirm')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
