import { PermissionBits } from 'librechat-data-provider';
import type { TArtifactEntry } from 'librechat-data-provider';
import { useArtifactLinkQuery } from '~/data-provider/Exhibits';
import { usePublicLinksOffered } from './offer';
import { isLasting } from './useLinked';

/** `maybe`: this person may not be told, or it could not be looked up. */
export type Waiting = 'yes' | 'no' | 'maybe';

/**
 * Whether an archived artifact has a public link, which opens it again once it is back. An entry
 * of the library says so itself; on the page of the artifact it is looked up.
 */
export default function useWaiting(artifact: TArtifactEntry, listed: boolean): Waiting {
  const isOffered = usePublicLinksOffered() && artifact.archivedAt != null;
  const mayShare = (artifact.permissions & PermissionBits.SHARE) !== 0;
  const { data } = useArtifactLinkQuery(artifact.artifactId, isOffered && mayShare && !listed);
  if (!isOffered) {
    return 'no';
  }
  if (!mayShare) {
    return 'maybe';
  }
  if (listed) {
    return artifact.isLinked ? 'yes' : 'no';
  }
  if (!data) {
    return 'maybe';
  }
  return isLasting(data.link) ? 'yes' : 'no';
}
