import { ResourceType } from 'librechat-data-provider';
import type { TArtifact } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { Dialog } from './Menu';
import { RecordSharingContext } from '~/components/Sharing/container';
import { useRefreshSharedArtifact } from '~/data-provider/Exhibits';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import Alone from '../public/Alone';
import Unarchive from './Unarchive';
import Sharing from '../Sharing';
import Details from './Details';
import Remove from './Remove';
import Unlink from './Unlink';

/** What the menu of an artifact asks about. */
export default function Dialogs({
  artifact,
  dialog,
  shown,
  onClose,
  triggerRef,
}: {
  artifact: TArtifact;
  dialog: Dialog;
  /** The version on screen, which a new public link shows. Without one, the newest. */
  shown?: number;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
}) {
  const refresh = useRefreshSharedArtifact(artifact.artifactId);
  if (dialog === 'edit') {
    return <Details artifact={artifact} onClose={onClose} triggerRef={triggerRef} />;
  }
  if (dialog === 'delete') {
    return <Remove artifact={artifact} onClose={onClose} triggerRef={triggerRef} />;
  }
  if (dialog === 'unarchive' || dialog === 'unarchive-linked') {
    return (
      <Unarchive
        artifact={artifact}
        isLinked={dialog === 'unarchive-linked'}
        onClose={onClose}
        triggerRef={triggerRef}
      />
    );
  }
  if (dialog === 'unlink') {
    return <Unlink artifact={artifact} onClose={onClose} triggerRef={triggerRef} />;
  }
  return (
    <RecordSharingContext.Provider value={artifact.records === true}>
      <GenericGrantAccessDialog
        open
        triggerRef={triggerRef}
        resourceDbId={artifact._id}
        resourceName={artifact.title}
        resourceType={ResourceType.ARTIFACT}
        onOpenChange={(open) => !open && onClose()}
        onGrantAccess={refresh}
        alone={<Alone artifactId={artifact.artifactId} />}
        extra={
          <Sharing
            artifactId={artifact.artifactId}
            kind={artifact.kind}
            isLive={artifact.isLive}
            hidesNames={artifact.hidesNames}
            shown={shown ?? artifact.currentVersion}
          />
        }
      />
    </RecordSharingContext.Provider>
  );
}
