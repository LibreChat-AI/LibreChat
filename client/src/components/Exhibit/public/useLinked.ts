import { PermissionBits } from 'librechat-data-provider';
import type { TArtifact } from 'librechat-data-provider';
import { useArtifactLinkQuery } from '~/data-provider/Exhibits';
import { usePublicLinksOffered } from './offer';

/**
 * Whether anyone can open the artifact with a public link. Asked only for someone who may share
 * it, with the request that the share dialog needs too.
 */
export default function useLinked(artifactId: string, artifact?: TArtifact | null): boolean {
  const mayShare = ((artifact?.permissions ?? 0) & PermissionBits.SHARE) !== 0;
  /** While it is archived, its link opens nothing. */
  const isAsked = usePublicLinksOffered() && mayShare && artifact?.archivedAt == null;
  const link = useArtifactLinkQuery(artifactId, isAsked).data?.link;
  if (!isAsked || !link) {
    return false;
  }
  return link.expiresAt === null || Date.parse(link.expiresAt) > Date.now();
}
