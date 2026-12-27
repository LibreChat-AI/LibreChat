import { useEffect, useState } from 'react';
import { PermissionBits } from 'librechat-data-provider';
import type { TArtifact, TArtifactLink } from 'librechat-data-provider';
import { useArtifactLinkQuery } from '~/data-provider/Exhibits';
import { usePublicLinksOffered } from './offer';

/** A timer cannot wait longer. After it, the rest is waited for. */
const LONGEST_WAIT = 2 ** 31 - 1;

const endOf = ({ expiresAt }: TArtifactLink): number =>
  expiresAt === null ? Infinity : Date.parse(expiresAt);

/** Whether its time is over, by its own end or by the most that is allowed now. */
export const hasEnded = (link: TArtifactLink): boolean => endOf(link) <= Date.now();

/** Whether there is a link that opens something, also if it has ended since it was loaded. */
export const isLasting = (link?: TArtifactLink | null): boolean =>
  link != null && !link.isBlocked && !hasEnded(link);

/**
 * Whether anyone can open the artifact with a public link. Asked only for someone who may share
 * it, with the request that the share dialog needs too.
 */
export default function useLinked(artifactId: string, artifact?: TArtifact | null): boolean {
  const mayShare = ((artifact?.permissions ?? 0) & PermissionBits.SHARE) !== 0;
  /** While it is archived, its link opens nothing. */
  const isAsked = usePublicLinksOffered() && mayShare && artifact?.archivedAt == null;
  const link = useArtifactLinkQuery(artifactId, isAsked).data?.link;
  const end = link ? endOf(link) : Infinity;
  const [checked, setChecked] = useState(0);
  const isLinked = isAsked && isLasting(link);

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
