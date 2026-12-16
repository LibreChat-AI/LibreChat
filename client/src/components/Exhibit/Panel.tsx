import { useCallback } from 'react';
import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { TArtifactAddress, TArtifactKind } from 'librechat-data-provider';
import type { ArtifactAddress } from './Viewer';
import {
  useArtifactQuery,
  useNewestArtifactQuery,
  useArtifactAddressQuery,
} from '~/data-provider/Exhibits';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { artifactError, isArtifactGone } from './errors';
import Versions from './Versions';
import Outdated from './Outdated';
import Viewer from './Viewer';

function addressOf(data: TArtifactAddress | undefined, error: unknown): ArtifactAddress {
  if (error) {
    if (artifactError(error)?.code === 'version_not_found') {
      return { status: 'pruned' };
    }
    return { status: isArtifactGone(error) ? 'gone' : 'error' };
  }
  return data
    ? { status: 'ready', url: data.url, expiresAt: Date.parse(data.expiresAt) }
    : { status: 'loading' };
}

export interface PanelProps {
  artifactId: string;
  version: number;
  /** Shown until the artifact has answered. */
  title: string;
  kind: TArtifactKind;
  onShow: (version: number) => void;
  onClose: () => void;
  /** See `Viewer`. */
  quiet?: boolean;
}

/** A standalone artifact with its versions, as far as the person may see and change them. */
export default function Panel({
  artifactId,
  version,
  title,
  kind,
  onShow,
  onClose,
  quiet,
}: PanelProps) {
  const { data, error, refetch } = useArtifactAddressQuery(artifactId, version);
  /** Also keeps the title and the versions in place while another version loads. */
  const { data: latest, error: latestError } = useArtifactQuery(artifactId, data !== undefined);
  const known = latest?.artifact;
  const isPruned = artifactError(error)?.code === 'version_not_found';
  const { error: newestError, refetch: findNewest } = useNewestArtifactQuery(artifactId, version);
  /** Only a clear answer ends what is shown. Not being able to ask does not. */
  const hasEnded = data !== undefined && isArtifactGone(latestError);
  const address = addressOf(data, hasEnded ? latestError : (isPruned && newestError) || error);

  const load = useCallback(async () => {
    if (!isPruned) {
      return (await refetch()).data?.url;
    }
    const found = await findNewest();
    if (found.isSuccess) {
      onShow(found.data.artifact.currentVersion);
    }
  }, [isPruned, findNewest, onShow, refetch]);

  const can = (bit: PermissionBits): boolean => ((known?.permissions ?? 0) & bit) !== 0;
  const newest = known?.currentVersion ?? version;
  return (
    <Viewer
      kind={known?.kind ?? kind}
      title={known?.title ?? title}
      version={version}
      address={address}
      artifactId={artifactId}
      onClose={onClose}
      quiet={quiet}
      onRenew={load}
      actions={
        known &&
        address.status !== 'gone' && (
          <>
            <Versions artifactId={artifactId} version={version} onShow={onShow} />
            {can(PermissionBits.SHARE) && (
              <GenericGrantAccessDialog
                compact
                resourceDbId={known._id}
                resourceName={known.title}
                resourceType={ResourceType.ARTIFACT}
              />
            )}
          </>
        )
      }
      notice={
        address.status === 'ready' &&
        version < newest && (
          <Outdated
            artifactId={artifactId}
            version={version}
            newest={newest}
            canRestore={can(PermissionBits.EDIT)}
            onShow={onShow}
          />
        )
      }
    />
  );
}
