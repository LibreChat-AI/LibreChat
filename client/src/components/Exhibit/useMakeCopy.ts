import { useRef } from 'react';
import { v4 } from 'uuid';
import axios from 'axios';
import { useToastContext } from '@librechat/client';
import { PermissionBits, Permissions, PermissionTypes } from 'librechat-data-provider';
import type { TArtifact } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  artifactError,
  isArtifactBlocked,
  useCopyArtifactMutation,
} from '~/data-provider/Exhibits';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import useLocalize from '~/hooks/useLocalize';

/** As on the server. */
const MAX_TITLE = 200;

function messageOf(error: unknown): TranslationKeys {
  if (isArtifactBlocked(error)) {
    return 'com_ui_exhibit_copy_blocked';
  }
  switch (artifactError(error)?.code) {
    case 'artifact_limit':
      return 'com_ui_exhibit_copy_limit';
    case 'not_found':
      return 'com_ui_exhibit_gone';
    case 'version_not_found':
      return 'com_ui_exhibit_pruned';
    default:
      return 'com_ui_exhibit_copy_error';
  }
}

/** Makes an artifact of the person's own from one version of this one, and says how it went. */
export default function useMakeCopy(artifact: TArtifact, version: number) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { artifactId, permissions, title } = artifact;
  const { mutateAsync, isLoading } = useCopyArtifactMutation(artifactId);
  const mayCreate = useHasAccess({
    permissionType: PermissionTypes.ARTIFACTS,
    permission: Permissions.CREATE,
  });
  /**
   * Names one copy. Kept only while the server has not answered, so that trying again after a lost
   * connection does not make a second one. After any answer, the next try is a new copy.
   */
  const key = useRef<string | null>(null);

  const make = async (): Promise<TArtifact | undefined> => {
    if (isLoading) {
      return undefined;
    }
    key.current ??= v4();
    const name = localize('com_ui_exhibit_copy_title', { 0: title });
    try {
      const copy = await mutateAsync({
        version,
        key: key.current,
        title: name.length > MAX_TITLE ? title : name,
      });
      key.current = null;
      showToast({
        status: 'success',
        message: localize('com_ui_exhibit_copied', { 0: copy.artifact.title }),
      });
      return copy.artifact;
    } catch (error) {
      if (!axios.isAxiosError(error) || error.response) {
        key.current = null;
      }
      showToast({ status: 'error', message: localize(messageOf(error)) });
      return undefined;
    }
  };

  return {
    make,
    isCopying: isLoading,
    canCopy: mayCreate && (permissions & PermissionBits.VIEW) !== 0,
  };
}
