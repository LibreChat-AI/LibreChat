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
} from '@librechat/client';
import type { TArtifact } from 'librechat-data-provider';
import type { RefObject } from 'react';
import useLocalize from '~/hooks/useLocalize';
import useArchive from './useArchive';

/** Asks before an artifact leaves the archive, because its public link then works again. */
export default function Unarchive({
  artifact,
  isLinked,
  onClose,
  triggerRef,
}: {
  artifact: TArtifact;
  /** False if it is not known whether there is a link. */
  isLinked: boolean;
  onClose: () => void;
  triggerRef?: RefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const { change, isChanging } = useArchive(artifact);

  /** Awaited, as the row with this dialog can be gone before its callbacks would run. */
  const bringBack = async () => {
    if (await change(false)) {
      onClose();
    }
  };

  return (
    <OGDialog
      open
      triggerRef={triggerRef}
      onOpenChange={(open) => {
        if (!open && !isChanging) {
          onClose();
        }
      }}
    >
      <OGDialogContent role="alertdialog" showCloseButton={false} className="w-11/12 max-w-md">
        <OGDialogHeader>
          <OGDialogTitle className="wrap-anywhere">
            {localize('com_ui_exhibit_unarchive_title', { 0: artifact.title })}
          </OGDialogTitle>
          <OGDialogDescription>
            {localize(
              isLinked ? 'com_ui_exhibit_unarchive_linked' : 'com_ui_exhibit_unarchive_maybe',
            )}
          </OGDialogDescription>
        </OGDialogHeader>
        <OGDialogFooter>
          <OGDialogClose asChild>
            <Button type="button" variant="outline" disabled={isChanging}>
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            type="button"
            disabled={isChanging}
            aria-busy={isChanging}
            onClick={() => void bringBack()}
          >
            {isChanging && <Spinner className="size-4" aria-hidden="true" />}
            {localize('com_ui_unarchive')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
