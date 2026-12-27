import { useToastContext } from '@librechat/client';
import type { TArtifact } from 'librechat-data-provider';
import { useArchiveArtifactMutation } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';

/** Archives an artifact or brings it back, and says how it went. */
export default function useArchive({ artifactId, archivedAt, title }: TArtifact) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { mutateAsync, isLoading } = useArchiveArtifactMutation(artifactId);
  const isArchived = archivedAt != null;

  /** Whether it worked. */
  const change = async (): Promise<boolean> => {
    try {
      await mutateAsync(!isArchived);
    } catch {
      showToast({ status: 'error', message: localize('com_ui_exhibit_archive_error') });
      return false;
    }
    showToast({
      status: 'success',
      message: localize(isArchived ? 'com_ui_exhibit_unarchived' : 'com_ui_exhibit_archived', {
        0: title,
      }),
    });
    return true;
  };

  return { change, isArchived, isChanging: isLoading };
}
