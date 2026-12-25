import type {
  TArtifactFindings,
  TArtifactKind,
  TArtifactVersionRef,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { AnswerCall } from './live/desk';
import type { Slots } from './embed/slots';
import type { FrameProps } from './Frame';
import Loading from './Loading';
import Notice from './Notice';
import { cn } from '~/utils';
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
  version: TArtifactVersionRef;
  title: string;
  kind?: TArtifactKind;
  address: ArtifactAddress;
  /** Asks for the address again and answers with it, or after `pruned` for another version. */
  onRenew: () => Promise<string | undefined>;
  /** See `Frame`. */
  onFindings: (findings: TArtifactFindings, renderId: string) => void;
  /** See `Frame`. */
  onCall?: AnswerCall;
  /** See `Frame`. */
  slots: Slots;
  /** See `Frame`. */
  round?: number;
  /** See `Frame`. */
  layer?: FrameProps['layer'];
  /** See `Shell`. */
  onClose?: () => void;
  /** See `Shell`. */
  quiet?: boolean;
  /** See `Shell`. */
  lead?: ReactNode;
  actions?: ReactNode;
  /** Between the header and the artifact. */
  notice?: ReactNode;
  /** Shown until the artifact is there for the first time, in place of a spinner. */
  cover?: ReactNode;
  /** Shown over the artifact, which stays loaded below it, or where there is none to show. */
  code?: ReactNode;
  /** Below the artifact. */
  footer?: ReactNode;
  /** In place of what is usually said when there is no artifact for this person. */
  absent?: ReactNode;
}

/** The panel that shows one version of a standalone artifact, read-only. */
export default function Viewer({
  artifactId,
  version,
  title,
  kind,
  address,
  onRenew,
  onFindings,
  onCall,
  slots,
  round,
  layer,
  onClose,
  quiet,
  lead,
  actions,
  notice,
  cover,
  code,
  footer,
  absent,
}: ViewerProps) {
  return (
    <Shell title={title} kind={kind} onClose={onClose} quiet={quiet} lead={lead} actions={actions}>
      {notice}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {address.status === 'ready' ? (
          <div className={cn('flex min-h-0 flex-1 flex-col', code && 'invisible')}>
            <Frame
              key={`${artifactId}:${version}`}
              title={title}
              url={address.url}
              expiresAt={address.expiresAt}
              onRenew={onRenew}
              onFindings={onFindings}
              onCall={onCall}
              slots={slots}
              round={round}
              layer={layer}
              cover={cover}
            />
          </div>
        ) : (
          !code && (
            <>
              {address.status === 'loading' && <Loading cover={cover} />}
              {address.status === 'gone' && (absent ?? <Notice reason="gone" />)}
              {(address.status === 'error' || address.status === 'pruned') && (
                <Notice
                  reason={address.status}
                  onRetry={() => void onRenew().catch(() => undefined)}
                />
              )}
            </>
          )
        )}
        {code && <div className="bg-surface-primary absolute inset-0 flex flex-col">{code}</div>}
      </div>
      {footer}
    </Shell>
  );
}
