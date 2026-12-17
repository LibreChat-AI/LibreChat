import { ResourceType } from 'librechat-data-provider';
import type { TArtifact } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { Dialog } from './Menu';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import Details from './Details';
import Remove from './Remove';

/** What the menu of an artifact asks about. */
export default function Dialogs({
  artifact,
  dialog,
  onClose,
  triggerRef,
}: {
  artifact: TArtifact;
  dialog: Dialog;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  if (dialog === 'edit') {
    return <Details artifact={artifact} onClose={onClose} triggerRef={triggerRef} />;
  }
  if (dialog === 'delete') {
    return <Remove artifact={artifact} onClose={onClose} triggerRef={triggerRef} />;
  }
  return (
    <GenericGrantAccessDialog
      open
      triggerRef={triggerRef}
      resourceDbId={artifact._id}
      resourceName={artifact.title}
      resourceType={ResourceType.ARTIFACT}
      onOpenChange={(open) => !open && onClose()}
    />
  );
}
