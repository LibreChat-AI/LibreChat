import { useCallback, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { CodeXml, Eye } from 'lucide-react';
import { parseDraft } from '@librechat/chat/react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { TArtifactAddress, TArtifactKind } from 'librechat-data-provider';
import type { ArtifactAddress } from './Viewer';
import {
  artifactError,
  isArtifactGone,
  useArtifactQuery,
  useNewestArtifactQuery,
  useArtifactAddressQuery,
} from '~/data-provider/Exhibits';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import useLocalize from '~/hooks/useLocalize';
import useFindings from './useFindings';
import { changingAtom } from './state';
import Versions from './Versions';
import Outdated from './Outdated';
import Problems from './Problems';
import Drawing from './Drawing';
import Viewer from './Viewer';
import Code from './Code';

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
  /** `held`: the version is an older one, where the person wants to stay. */
  onShow: (version: number, held: boolean) => void;
  onClose: () => void;
  /** Puts a request to the agent into the composer. The person reads it and sends it, or not. */
  onAsk?: (request: string) => void;
  /** See `Viewer`. */
  quiet?: boolean;
  /** See `Exhibit`. */
  drawn?: string;
}

/** A standalone artifact with its versions, as far as the person may see and change them. */
export default function Panel({
  artifactId,
  version,
  title,
  kind,
  onShow,
  onClose,
  onAsk,
  quiet,
  drawn,
}: PanelProps) {
  const localize = useLocalize();
  const [isCode, setCode] = useState(false);
  const [path, setPath] = useState<string | null>(null);
  const isChanging = useAtomValue(changingAtom).has(artifactId);
  const { data, error, refetch } = useArtifactAddressQuery(artifactId, version);
  /** Also keeps the title and the versions in place while another version loads. */
  const { data: known } = useArtifactQuery(artifactId);
  const isPruned = artifactError(error)?.code === 'version_not_found';
  const { error: newestError, refetch: findNewest } = useNewestArtifactQuery(artifactId, version);
  const hasEnded = data !== undefined && known === null;
  const address: ArtifactAddress = hasEnded
    ? { status: 'gone' }
    : addressOf(data, (isPruned && newestError) || error);

  const load = useCallback(async () => {
    if (!isPruned) {
      return (await refetch()).data?.url;
    }
    const found = await findNewest();
    if (found.isSuccess) {
      onShow(found.data.artifact.currentVersion, false);
    }
  }, [isPruned, findNewest, onShow, refetch]);

  const { findings, take } = useFindings(artifactId, data?.version);
  const codeLabel = localize(isCode ? 'com_ui_preview' : 'com_ui_show_code');
  const CodeIcon = isCode ? Eye : CodeXml;
  const can = (bit: PermissionBits): boolean => ((known?.permissions ?? 0) & bit) !== 0;
  const draft = useMemo(() => (drawn ? parseDraft(drawn) : null), [drawn]);
  const newest = known?.currentVersion ?? version;
  /** The list of versions may have been loaded since, and know of a newer one. */
  const show = (next: number, listed = next) => onShow(next, next < Math.max(newest, listed));
  /**
   * Only names the artifact. What the page says about its errors stays out of the person's own
   * words: the agent reads it with its tool, where it is marked as coming from the page.
   */
  const ask =
    onAsk && version === newest && can(PermissionBits.EDIT)
      ? () =>
          onAsk(
            localize('com_ui_exhibit_fix_request', {
              0: known?.title ?? title,
              1: String(version),
            }),
          )
      : undefined;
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
      onFindings={take}
      footer={
        address.status === 'ready' && findings && <Problems findings={findings} onFix={ask} />
      }
      cover={draft && <Drawing draft={draft} title={title} />}
      code={
        isCode &&
        data && (
          <Code artifactId={artifactId} version={data.version} path={path} onChoose={setPath} />
        )
      }
      actions={
        known &&
        address.status !== 'gone' && (
          <>
            {isChanging && (
              <span role="status" className="text-text-secondary flex items-center gap-1.5 text-xs">
                <Spinner className="size-3.5" aria-hidden="true" />
                <span className="@max-md/exhibit:sr-only">{localize('com_ui_updating')}</span>
              </span>
            )}
            <TooltipAnchor
              side="bottom"
              description={codeLabel}
              render={
                <Button
                  size="icon"
                  type="button"
                  variant="ghost"
                  onClick={() => setCode(!isCode)}
                  aria-label={codeLabel}
                  className="size-9"
                >
                  <CodeIcon className="size-4" aria-hidden="true" />
                </Button>
              }
            />
            <Versions artifactId={artifactId} version={version} onShow={show} />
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
            onShow={show}
          />
        )
      }
    />
  );
}
