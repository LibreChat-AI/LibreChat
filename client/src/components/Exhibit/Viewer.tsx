import { Spinner } from '@librechat/client';
import type { TArtifactKind } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import useLocalize from '~/hooks/useLocalize';
import Notice from './Notice';
import Frame from './Frame';
import Shell from './Shell';

/** Where the version can be seen. `gone` covers no access too: the server does not say which. */
export type ArtifactAddress =
  | { status: 'loading' }
  | { status: 'ready'; url: string; expiresAt: number }
  | { status: 'gone' }
  /** The artifact is there, this version no longer is. */
  | { status: 'pruned' }
  | { status: 'error' };

export interface ViewerProps {
  artifactId: string;
  version: number;
  title: string;
  kind: TArtifactKind;
  address: ArtifactAddress;
  /** Asks for the address again and answers with it, or after `pruned` for another version. */
  onRenew: () => Promise<string | undefined>;
  onClose: () => void;
  /** See `Shell`. */
  quiet?: boolean;
  actions?: ReactNode;
  /** Between the header and the artifact. */
  notice?: ReactNode;
}

/** The panel that shows one version of a standalone artifact, read-only. */
export default function Viewer({
  artifactId,
  version,
  title,
  kind,
  address,
  onRenew,
  onClose,
  quiet,
  actions,
  notice,
}: ViewerProps) {
  const localize = useLocalize();
  return (
    <Shell title={title} kind={kind} onClose={onClose} quiet={quiet} actions={actions}>
      {notice}
      {address.status === 'ready' ? (
        <Frame
          key={`${artifactId}:${version}`}
          title={title}
          url={address.url}
          expiresAt={address.expiresAt}
          onRenew={onRenew}
        />
      ) : (
        <div className="min-h-0 flex-1">
          {address.status === 'loading' && (
            <div
              role="status"
              className="text-text-secondary flex h-full items-center justify-center gap-2 text-sm"
            >
              <Spinner className="size-4" aria-hidden="true" />
              {localize('com_ui_exhibit_loading')}
            </div>
          )}
          {address.status === 'gone' && <Notice reason="gone" />}
          {(address.status === 'error' || address.status === 'pruned') && (
            <Notice reason={address.status} onRetry={() => void onRenew().catch(() => undefined)} />
          )}
        </div>
      )}
    </Shell>
  );
}
