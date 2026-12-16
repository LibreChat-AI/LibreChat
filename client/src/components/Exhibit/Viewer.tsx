import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import type { TArtifactKind } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import useLocalize from '~/hooks/useLocalize';
import Notice from './Notice';
import Frame from './Frame';

const KINDS: Record<TArtifactKind, TranslationKeys> = {
  html: 'com_ui_artifact_format_html',
  react: 'com_ui_artifact_format_react',
  document: 'com_ui_artifact_format_document',
  diagram: 'com_ui_artifact_format_diagram',
};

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
  /** Leaves the focus where it is. Set where the panel opened without being asked for. */
  quiet?: boolean;
  /** Between the title and the close button. */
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
  quiet = false,
  actions,
  notice,
}: ViewerProps) {
  const localize = useLocalize();
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();

  /** Read when the panel opens. What changes later is not another opening. */
  const isQuiet = useRef(quiet);
  useEffect(() => {
    const opener = document.activeElement;
    if (!isQuiet.current) {
      heading.current?.focus();
    }
    return () => {
      /** Only the focus that went away with the panel. A person who is elsewhere stays there. */
      const isLost = document.activeElement === null || document.activeElement === document.body;
      if (isLost && opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  return (
    <section
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        /** Keys pressed in a menu or dialog of the panel arrive here too, from outside of it. */
        const isInside = event.target instanceof Node && event.currentTarget.contains(event.target);
        if (event.key === 'Escape' && isInside && !event.defaultPrevented) {
          onClose();
        }
      }}
      className="bg-surface-primary text-text-primary @container/exhibit flex h-full w-full flex-col overflow-hidden"
    >
      <header className="border-border-light bg-surface-primary-alt flex h-13 shrink-0 items-center gap-3 border-b px-3">
        <h2
          id={headingId}
          ref={heading}
          tabIndex={-1}
          className="min-w-0 truncate text-sm font-semibold focus-visible:outline-hidden"
        >
          {title}
        </h2>
        <span className="text-text-secondary shrink-0 text-xs @max-sm/exhibit:hidden">
          {localize(KINDS[kind])}
        </span>
        <div className="ms-auto flex shrink-0 items-center gap-1">
          {/* A panel beside a narrow chat can get so small that only the way out fits. */}
          <div className="flex items-center gap-1 @max-3xs/exhibit:hidden">{actions}</div>
          <Button
            size="icon"
            variant="ghost"
            onClick={onClose}
            className="size-9"
            aria-label={localize('com_ui_artifact_close')}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </header>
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
    </section>
  );
}
