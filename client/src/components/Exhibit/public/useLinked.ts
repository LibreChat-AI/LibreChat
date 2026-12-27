import { useEffect, useState } from 'react';
import { PermissionBits } from 'librechat-data-provider';
import type { TArtifact } from 'librechat-data-provider';
import { useArtifactLinkQuery } from '~/data-provider/Exhibits';
import { usePublicLinksOffered } from './offer';

/** A timer cannot wait longer. After it, the rest is waited for. */
const LONGEST_WAIT = 2 ** 31 - 1;

/**
 * Whether anyone can open the artifact with a public link. Asked only for someone who may share
 * it, with the request that the share dialog needs too.
 */
export default function useLinked(artifactId: string, artifact?: TArtifact | null): boolean {
  const mayShare = ((artifact?.permissions ?? 0) & PermissionBits.SHARE) !== 0;
  /** While it is archived, its link opens nothing. */
  const isAsked = usePublicLinksOffered() && mayShare && artifact?.archivedAt == null;
  const link = useArtifactLinkQuery(artifactId, isAsked).data?.link;
  const end = link?.expiresAt ? Date.parse(link.expiresAt) : Infinity;
  const [checked, setChecked] = useState(0);
  const isLinked = isAsked && link != null && !link.isBlocked && end > Date.now();

  /** The page can be open when the link ends. */
  useEffect(() => {
    if (!isLinked || end === Infinity) {
      return;
    }
    const timer = setTimeout(
      () => setChecked(Date.now()),
      Math.min(end - Date.now(), LONGEST_WAIT),
    );
    return () => clearTimeout(timer);
  }, [isLinked, end, checked]);
  return isLinked;
}
