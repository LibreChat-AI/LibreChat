import { useArtifactLinkQuery } from '~/data-provider/Exhibits';
import { usePublicLinksOffered } from './offer';
import useLocalize from '~/hooks/useLocalize';

/**
 * Who can open an artifact that no person or group was added to. "Only you" is said once it is
 * known that there is no public link, or that it opens nothing.
 */
export default function Alone({ artifactId }: { artifactId: string }) {
  const localize = useLocalize();
  const isOffered = usePublicLinksOffered();
  const { data, isError } = useArtifactLinkQuery(artifactId, isOffered);
  if (!isOffered || data?.link === null || data?.link.isBlocked) {
    return <>{localize('com_ui_share_only_you')}</>;
  }
  if (data) {
    return <>{localize('com_ui_exhibit_share_link_only')}</>;
  }
  return <>{isError && localize('com_ui_exhibit_share_nobody')}</>;
}
